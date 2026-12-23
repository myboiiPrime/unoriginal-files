import { clearSession, getConfig, getSession, isSessionValid } from "./auth.js";

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function stripTrailingSlash(url) {
  return String(url || "").replace(/\/+$/, "");
}

async function parseErrorResponse(response) {
  try {
    const data = await response.json();
    if (data && typeof data === "object") {
      return {
        code: typeof data.error === "string" ? data.error : "request_failed",
        message: typeof data.message === "string" ? data.message : `Request failed (${response.status}).`
      };
    }
  } catch {
    // Response had no JSON body.
  }
  return {
    code: "request_failed",
    message: `Request failed (${response.status}).`
  };
}

export async function publicApiRequest(path, options = {}) {
  const cfg = getConfig();
  const url = `${stripTrailingSlash(cfg.apiBaseUrl)}${path}`;
  const headers = {};
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  if (response.status === 204) {
    return null;
  }

  if (!response.ok) {
    const err = await parseErrorResponse(response);
    throw new ApiError(response.status, err.code, err.message);
  }

  return response.json();
}

export async function apiRequest(path, options = {}) {
  const session = getSession();
  // Check token expiry before calling so API Gateway JWT 401 (no CORS headers) doesn't appear as a network error.
  if (!isSessionValid(session)) {
    clearSession();
    throw new ApiError(401, "unauthorized", "Your session has expired. Please sign in again.");
  }

  const cfg = getConfig();
  const url = `${stripTrailingSlash(cfg.apiBaseUrl)}${path}`;
  const headers = {
    Authorization: `Bearer ${session.idToken}`
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  if (response.status === 401) {
    clearSession();
    const err = await parseErrorResponse(response);
    throw new ApiError(401, "unauthorized", err.message || "Your session has expired. Please sign in again.");
  }

  if (response.status === 204) {
    return null;
  }

  if (!response.ok) {
    const err = await parseErrorResponse(response);
    throw new ApiError(response.status, err.code, err.message);
  }

  return response.json();
}

export async function uploadToPresignedUrl(uploadUrl, requiredHeaders, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl, true);

    if (requiredHeaders && typeof requiredHeaders === "object") {
      for (const [key, value] of Object.entries(requiredHeaders)) {
        if (key.toLowerCase() !== "authorization" && value !== undefined && value !== null) {
          xhr.setRequestHeader(key, String(value));
        }
      }
    }

    if (typeof onProgress === "function") {
      xhr.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable && event.total > 0) {
          const percent = Math.min(100, Math.round((event.loaded / event.total) * 100));
          onProgress(percent, event.loaded, event.total);
        }
      });
    }

    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === "function") {
          onProgress(100, file.size, file.size);
        }
        resolve();
      } else {
        reject(new ApiError(xhr.status, "upload_failed", `Upload to storage failed (${xhr.status}).`));
      }
    });

    xhr.addEventListener("error", () => {
      reject(new ApiError(0, "upload_failed", "Network error during upload."));
    });

    xhr.addEventListener("abort", () => {
      reject(new ApiError(0, "upload_failed", "Upload was cancelled."));
    });

    xhr.send(file);
  });
}
