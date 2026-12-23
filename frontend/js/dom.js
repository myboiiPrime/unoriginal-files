export function el(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.className) {
    node.className = options.className;
  }
  if (options.text !== undefined) {
    node.textContent = String(options.text);
  }
  if (options.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) {
      if (value !== undefined && value !== null) {
        node.setAttribute(key, String(value));
      }
    }
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

export function show(node) {
  node.hidden = false;
}

export function hide(node) {
  node.hidden = true;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

export function formatDate(isoString) {
  if (!isoString) {
    return "—";
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

export function formatRelativeExpiry(isoString, nowMs = Date.now()) {
  if (!isoString) {
    return { label: "Expired", isSoon: true };
  }
  const expiresMs = new Date(isoString).getTime();
  if (Number.isNaN(expiresMs)) {
    return { label: "Expired", isSoon: true };
  }
  const diffMs = expiresMs - nowMs;
  if (diffMs <= 0) {
    return { label: "Expired", isSoon: true };
  }

  const totalMinutes = Math.floor(diffMs / 60000);
  if (totalMinutes < 60) {
    return {
      label: totalMinutes <= 1 ? "in <1m" : `in ${totalMinutes}m`,
      isSoon: true
    };
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return {
      label: remMinutes > 0 ? `in ${totalHours}h ${remMinutes}m` : `in ${totalHours}h`,
      isSoon: true
    };
  }

  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return {
    label: remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`,
    isSoon: false
  };
}

export function getFileCategory(fileName, contentType) {
  const name = String(fileName || "").toLowerCase();
  const mime = String(contentType || "").toLowerCase();
  const dotIndex = name.lastIndexOf(".");
  const ext = dotIndex >= 0 ? name.slice(dotIndex) : "";

  if (mime === "application/pdf" || ext === ".pdf") {
    return { label: "PDF", badgeClass: "badge-pdf" };
  }
  if (
    mime.startsWith("image/") ||
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".avif"].includes(ext)
  ) {
    return { label: "IMG", badgeClass: "badge-img" };
  }
  if (
    mime.includes("zip") ||
    mime.includes("tar") ||
    mime.includes("gzip") ||
    mime.includes("7z") ||
    [".zip", ".tar", ".gz", ".tgz", ".7z", ".rar"].includes(ext)
  ) {
    return { label: "ZIP", badgeClass: "badge-zip" };
  }
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    [".json", ".js", ".mjs", ".ts", ".py", ".md", ".txt", ".csv", ".yaml", ".yml", ".xml", ".sql"].includes(ext)
  ) {
    return { label: "TXT", badgeClass: "badge-code" };
  }
  if (
    mime.startsWith("audio/") ||
    mime.startsWith("video/") ||
    [".mp4", ".mp3", ".mov", ".wav", ".webm", ".flac", ".m4a", ".mkv"].includes(ext)
  ) {
    return { label: "MEDIA", badgeClass: "badge-media" };
  }
  return { label: "FILE", badgeClass: "badge-file" };
}

export function initThemeToggle(buttonId = "theme-toggle-btn") {
  const button = document.getElementById(buttonId);
  if (!button) {
    return;
  }

  const syncLabel = () => {
    const isLight = document.documentElement.dataset.theme === "light";
    button.textContent = isLight ? "Dark mode" : "Light mode";
    button.setAttribute("aria-pressed", String(isLight));
  };

  syncLabel();
  button.addEventListener("click", () => {
    const isLight = document.documentElement.dataset.theme === "light";
    if (isLight) {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = "light";
    }
    syncLabel();
  });
}

export function showToast(container, message, variant = "info", durationMs = 4500) {
  if (!container || !message) {
    return;
  }

  const safeVariant = ["success", "error", "info"].includes(variant) ? variant : "info";
  const toast = el("div", {
    className: `toast toast-${safeVariant}`,
    attrs: { role: safeVariant === "error" ? "alert" : "status" }
  });

  const textSpan = el("span", { text: message });
  const dismissBtn = el("button", {
    className: "toast-dismiss",
    text: "×",
    attrs: { type: "button", "aria-label": "Dismiss notification" }
  });

  const timerId = window.setTimeout(() => {
    toast.remove();
  }, durationMs);

  dismissBtn.addEventListener("click", () => {
    window.clearTimeout(timerId);
    toast.remove();
  });

  toast.appendChild(textSpan);
  toast.appendChild(dismissBtn);
  container.appendChild(toast);
}
