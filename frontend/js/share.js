import { ApiError, publicApiRequest } from "./api.js";
import {
  formatBytes,
  formatDate,
  formatRelativeExpiry,
  getFileCategory,
  hide,
  initThemeToggle,
  show
} from "./dom.js";

const loadingEl = document.getElementById("share-loading");
const errorEl = document.getElementById("share-error");
const detailsEl = document.getElementById("share-details");
const metaFileBadge = document.getElementById("meta-file-badge");
const metaFileName = document.getElementById("meta-file-name");
const metaContentType = document.getElementById("meta-content-type");
const metaSize = document.getElementById("meta-size");
const metaExpiryRelative = document.getElementById("meta-expiry-relative");
const metaExpires = document.getElementById("meta-expires");
const metaRemaining = document.getElementById("meta-remaining");
const downloadBtn = document.getElementById("download-btn");
const downloadStatus = document.getElementById("download-status");

const SHARE_TOKEN_REGEX = /^(?:[A-Za-z0-9_-]{16}|[A-Za-z0-9_-]{43})$/;

function extractShareToken(hash) {
  const raw = String(hash || "").replace(/^#/, "").trim();
  if (!raw) {
    return "";
  }
  if (SHARE_TOKEN_REGEX.test(raw)) {
    return raw;
  }
  const params = new URLSearchParams(raw);
  const legacy = params.get("t") || "";
  return SHARE_TOKEN_REGEX.test(legacy) ? legacy : "";
}

function showError(message) {
  hide(loadingEl);
  hide(detailsEl);
  errorEl.textContent = message;
  show(errorEl);
}

function getFriendlyShareError(error) {
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return "This share link was not found. It may have been deleted or typed incorrectly.";
    }
    if (error.status === 410) {
      return "This share link has expired or reached its maximum number of downloads.";
    }
    if (error.status === 400) {
      return "This share link is invalid.";
    }
  }
  return "Could not load the shared file right now. Please try again later.";
}

async function handleDownload(token) {
  downloadBtn.disabled = true;
  downloadStatus.className = "status-text";
  downloadStatus.textContent = "Preparing your encrypted download...";

  try {
    const data = await publicApiRequest(`/shares/${encodeURIComponent(token)}/download`, {
      method: "POST"
    });
    if (typeof data.downloadsRemaining === "number") {
      metaRemaining.textContent = String(data.downloadsRemaining);
    }
    downloadStatus.className = "status-text status-text-success";
    downloadStatus.textContent = "Download started.";
    window.location.assign(data.downloadUrl);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 410)) {
      showError(getFriendlyShareError(error));
      return;
    }
    downloadStatus.className = "status-text status-text-error";
    downloadStatus.textContent = error.message || "Download failed.";
  } finally {
    downloadBtn.disabled = false;
  }
}

async function init() {
  initThemeToggle();

  // Keep hash intact so users can reload the page; never send the token anywhere except the API path.
  const token = extractShareToken(window.location.hash);

  if (!token) {
    showError("This share link is invalid or incomplete.");
    return;
  }

  try {
    const data = await publicApiRequest(`/shares/${encodeURIComponent(token)}`);
    const category = getFileCategory(data.fileName, data.contentType);
    metaFileBadge.className = `file-badge ${category.badgeClass}`;
    metaFileBadge.textContent = category.label;
    metaFileName.textContent = data.fileName;
    metaContentType.textContent = data.contentType;
    metaSize.textContent = formatBytes(data.size);

    const relExpiry = formatRelativeExpiry(data.expiresAt);
    metaExpiryRelative.className = relExpiry.isSoon ? "expiry-pill expiry-soon" : "expiry-pill";
    metaExpiryRelative.textContent = relExpiry.label;
    metaExpires.textContent = `(${formatDate(data.expiresAt)})`;
    metaRemaining.textContent = String(data.downloadsRemaining);

    hide(loadingEl);
    show(detailsEl);

    downloadBtn.addEventListener("click", () => handleDownload(token));
  } catch (error) {
    showError(getFriendlyShareError(error));
  }
}

init();
