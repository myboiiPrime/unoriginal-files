import {
  clearSession,
  getConfig,
  getSession,
  isSessionValid,
  logout,
  startGithubLogin,
  startPkceLogin
} from "./auth.js";
import { apiRequest, ApiError, uploadToPresignedUrl } from "./api.js";
import {
  clear,
  el,
  formatBytes,
  formatDate,
  formatRelativeExpiry,
  getFileCategory,
  hide,
  initThemeToggle,
  show,
  showToast
} from "./dom.js";

const statusBanner = document.getElementById("status-banner");
const toastContainer = document.getElementById("toast-container");
const userBar = document.getElementById("user-bar");
const userEmail = document.getElementById("user-email");
const logoutBtn = document.getElementById("logout-btn");

const loginView = document.getElementById("login-view");
const loginCognitoBtn = document.getElementById("login-cognito-btn");
const loginGoogleBtn = document.getElementById("login-google-btn");
const loginGithubBtn = document.getElementById("login-github-btn");

const vaultView = document.getElementById("vault-view");
const statFileCount = document.getElementById("stat-file-count");
const statTotalSize = document.getElementById("stat-total-size");
const statNextExpiry = document.getElementById("stat-next-expiry");

const uploadLimitNote = document.getElementById("upload-limit-note");
const dropzone = document.getElementById("dropzone");
const fileInput = document.getElementById("file-input");
const uploadProgressWrap = document.getElementById("upload-progress-wrap");
const uploadProgressLabel = document.getElementById("upload-progress-label");
const uploadProgressPercent = document.getElementById("upload-progress-percent");
const uploadProgress = document.getElementById("upload-progress");
const uploadStatus = document.getElementById("upload-status");

const fileSearch = document.getElementById("file-search");
const fileSort = document.getElementById("file-sort");
const refreshBtn = document.getElementById("refresh-btn");
const filesEmpty = document.getElementById("files-empty");
const filesNoMatches = document.getElementById("files-no-matches");
const clearSearchBtn = document.getElementById("clear-search-btn");
const filesTableWrap = document.getElementById("files-table-wrap");
const filesTbody = document.getElementById("files-tbody");

const shareDialog = document.getElementById("share-dialog");
const shareFileName = document.getElementById("share-file-name");
const shareCloseBtn = document.getElementById("share-close-btn");
const shareForm = document.getElementById("share-form");
const shareHoursSelect = document.getElementById("share-hours");
const shareMaxDownloadsSelect = document.getElementById("share-max-downloads");
const shareSubmitBtn = document.getElementById("share-submit-btn");
const shareResult = document.getElementById("share-result");
const shareUrlOutput = document.getElementById("share-url-output");
const shareCopyBtn = document.getElementById("share-copy-btn");
const shareResultMeta = document.getElementById("share-result-meta");
const shareStatus = document.getElementById("share-status");

const deleteDialog = document.getElementById("delete-dialog");
const deleteCloseBtn = document.getElementById("delete-close-btn");
const deleteCancelBtn = document.getElementById("delete-cancel-btn");
const deleteConfirmBtn = document.getElementById("delete-confirm-btn");
const deleteFileName = document.getElementById("delete-file-name");

let allFiles = [];
let activeShareFile = null;
let activeDeleteFile = null;
let isUploading = false;
let copyResetTimer = null;

function setBanner(message, variant = "info") {
  if (!message) {
    statusBanner.textContent = "";
    hide(statusBanner);
    return;
  }
  statusBanner.className = "banner";
  if (variant === "error") {
    statusBanner.classList.add("banner-error");
  } else if (variant === "success") {
    statusBanner.classList.add("banner-success");
  }
  statusBanner.textContent = message;
  show(statusBanner);
}

function setStatus(node, message, variant = "muted") {
  node.className = "status-text";
  if (variant === "error") {
    node.classList.add("status-text-error");
  } else if (variant === "success") {
    node.classList.add("status-text-success");
  }
  node.textContent = message;
}

function closeShareDialog() {
  activeShareFile = null;
  if (copyResetTimer !== null) {
    window.clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
  shareCopyBtn.textContent = "Copy";
  hide(shareResult);
  setStatus(shareStatus, "");
  if (shareDialog.open) {
    shareDialog.close();
  }
}

function closeDeleteDialog() {
  activeDeleteFile = null;
  deleteConfirmBtn.disabled = false;
  if (deleteDialog.open) {
    deleteDialog.close();
  }
}

function renderLoginView() {
  hide(userBar);
  hide(vaultView);
  closeShareDialog();
  closeDeleteDialog();
  show(loginView);
  allFiles = [];
}

function renderVaultView(session) {
  userEmail.textContent = session.email || "Signed in";
  show(userBar);
  hide(loginView);
  show(vaultView);
}

function handleAuthError(error) {
  if (error instanceof ApiError && error.status === 401) {
    clearSession();
    renderLoginView();
    setBanner(error.message || "Your session has expired. Please sign in again.", "error");
    return true;
  }
  return false;
}

function updateStats(files) {
  const count = files.length;
  const totalBytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  statFileCount.textContent = String(count);
  statTotalSize.textContent = formatBytes(totalBytes);

  if (count === 0) {
    statNextExpiry.textContent = "—";
    return;
  }

  let earliestIso = null;
  let earliestMs = Infinity;
  for (const file of files) {
    const ms = new Date(file.expiresAt).getTime();
    if (Number.isFinite(ms) && ms < earliestMs) {
      earliestMs = ms;
      earliestIso = file.expiresAt;
    }
  }

  if (!earliestIso) {
    statNextExpiry.textContent = "—";
    return;
  }

  const relative = formatRelativeExpiry(earliestIso);
  statNextExpiry.textContent = relative.label;
  statNextExpiry.setAttribute("title", formatDate(earliestIso));
}

function getVisibleFiles() {
  const query = fileSearch.value.trim().toLowerCase();
  const sortMode = fileSort.value;

  const filtered = query
    ? allFiles.filter((file) => String(file.fileName || "").toLowerCase().includes(query))
    : [...allFiles];

  filtered.sort((a, b) => {
    switch (sortMode) {
      case "name":
        return String(a.fileName || "").localeCompare(String(b.fileName || ""), undefined, { sensitivity: "base" });
      case "size":
        return (Number(b.size) || 0) - (Number(a.size) || 0);
      case "expiry":
        return (new Date(a.expiresAt).getTime() || 0) - (new Date(b.expiresAt).getTime() || 0);
      case "newest":
      default:
        return (new Date(b.createdAt).getTime() || 0) - (new Date(a.createdAt).getTime() || 0);
    }
  });

  return filtered;
}

function openShareDialog(file) {
  activeShareFile = file;
  shareFileName.textContent = file.fileName;
  shareUrlOutput.value = "";
  shareResultMeta.textContent = "";
  shareCopyBtn.textContent = "Copy";
  hide(shareResult);
  setStatus(shareStatus, "");
  shareDialog.showModal();
}

function openDeleteDialog(file) {
  activeDeleteFile = file;
  deleteFileName.textContent = `"${file.fileName}"`;
  deleteConfirmBtn.disabled = false;
  deleteDialog.showModal();
}

function renderFilesTable() {
  clear(filesTbody);

  if (allFiles.length === 0) {
    hide(filesTableWrap);
    hide(filesNoMatches);
    show(filesEmpty);
    return;
  }

  const visibleFiles = getVisibleFiles();
  if (visibleFiles.length === 0) {
    hide(filesTableWrap);
    hide(filesEmpty);
    show(filesNoMatches);
    return;
  }

  hide(filesEmpty);
  hide(filesNoMatches);
  show(filesTableWrap);

  for (const file of visibleFiles) {
    const tr = el("tr");

    const nameTd = el("td");
    const nameCell = el("div", { className: "file-name-cell" });
    const category = getFileCategory(file.fileName, file.contentType);
    const badge = el("span", {
      className: `file-badge ${category.badgeClass}`,
      text: category.label
    });
    const nameSpan = el("span", { text: file.fileName });
    nameCell.appendChild(badge);
    nameCell.appendChild(nameSpan);
    nameTd.appendChild(nameCell);

    const sizeTd = el("td", { className: "size-cell", text: formatBytes(file.size) });

    const expiresTd = el("td", { className: "expiry-cell" });
    const relExpiry = formatRelativeExpiry(file.expiresAt);
    const expiryPill = el("span", {
      className: relExpiry.isSoon ? "expiry-pill expiry-soon" : "expiry-pill",
      text: relExpiry.label,
      attrs: { title: formatDate(file.expiresAt) }
    });
    expiresTd.appendChild(expiryPill);

    const actionsTd = el("td", { className: "col-actions" });
    const actionsWrap = el("div", { className: "row-actions" });

    const downloadBtn = el("button", {
      className: "btn btn-secondary btn-sm",
      text: "Download",
      attrs: { type: "button" }
    });
    downloadBtn.addEventListener("click", () => handleDownload(file, downloadBtn));

    const shareBtn = el("button", {
      className: "btn btn-secondary btn-sm",
      text: "Share",
      attrs: { type: "button" }
    });
    shareBtn.addEventListener("click", () => openShareDialog(file));

    const deleteBtn = el("button", {
      className: "btn btn-danger btn-sm",
      text: "Delete",
      attrs: { type: "button" }
    });
    deleteBtn.addEventListener("click", () => openDeleteDialog(file));

    actionsWrap.appendChild(downloadBtn);
    actionsWrap.appendChild(shareBtn);
    actionsWrap.appendChild(deleteBtn);
    actionsTd.appendChild(actionsWrap);

    tr.appendChild(nameTd);
    tr.appendChild(sizeTd);
    tr.appendChild(expiresTd);
    tr.appendChild(actionsTd);
    filesTbody.appendChild(tr);
  }
}

async function loadFiles() {
  refreshBtn.disabled = true;
  try {
    const data = await apiRequest("/files");
    allFiles = data && Array.isArray(data.files) ? data.files : [];
    updateStats(allFiles);
    renderFilesTable();
  } catch (error) {
    if (!handleAuthError(error)) {
      setBanner(error.message || "Could not load files.", "error");
    }
  } finally {
    refreshBtn.disabled = false;
  }
}

function updateUploadProgress(label, percent) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  uploadProgressLabel.textContent = label;
  uploadProgressPercent.textContent = `${clamped}%`;
  uploadProgress.value = clamped;
}

async function processFileUploads(fileList) {
  if (isUploading) {
    showToast(toastContainer, "An upload is already in progress.", "info");
    return;
  }

  const files = Array.from(fileList || []);
  if (files.length === 0) {
    return;
  }

  setBanner("");
  const cfg = getConfig();
  const maxBytes = Number(cfg.maxUploadBytes) || 104857600;

  isUploading = true;
  fileInput.disabled = true;
  show(uploadProgressWrap);
  setStatus(uploadStatus, "");

  let uploadedCount = 0;
  const failures = [];

  try {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const prefix = `Uploading "${file.name}" (${i + 1}/${files.length})`;

      if (file.size <= 0) {
        failures.push(`${file.name} (empty file)`);
        continue;
      }
      if (file.size > maxBytes) {
        failures.push(`${file.name} (exceeds ${formatBytes(maxBytes)})`);
        continue;
      }

      try {
        updateUploadProgress(`${prefix} — requesting link...`, 0);
        const initData = await apiRequest("/files/upload-url", {
          method: "POST",
          body: {
            fileName: file.name,
            contentType: file.type || "application/octet-stream",
            size: file.size
          }
        });

        await uploadToPresignedUrl(initData.uploadUrl, initData.headers, file, (percent) => {
          updateUploadProgress(`${prefix} — ${percent}%`, percent);
        });

        updateUploadProgress(`${prefix} — finalizing...`, 100);
        await apiRequest(`/files/${encodeURIComponent(initData.fileId)}/complete`, {
          method: "POST"
        });

        uploadedCount += 1;
      } catch (error) {
        if (handleAuthError(error)) {
          return;
        }
        failures.push(`${file.name} (${error.message || "upload failed"})`);
      }
    }

    if (uploadedCount > 0 && failures.length === 0) {
      const msg = uploadedCount === 1
        ? `Uploaded "${files[0].name}".`
        : `Uploaded ${uploadedCount} file(s).`;
      setStatus(uploadStatus, msg, "success");
      showToast(toastContainer, msg, "success");
    } else if (uploadedCount > 0 && failures.length > 0) {
      const msg = `Uploaded ${uploadedCount} file(s). Failed: ${failures.join(", ")}.`;
      setStatus(uploadStatus, msg, "error");
      showToast(toastContainer, msg, "error", 6500);
    } else if (failures.length > 0) {
      const msg = `Could not upload: ${failures.join(", ")}.`;
      setStatus(uploadStatus, msg, "error");
      showToast(toastContainer, msg, "error", 6500);
    }

    if (uploadedCount > 0) {
      await loadFiles();
    }
  } finally {
    isUploading = false;
    fileInput.disabled = false;
    fileInput.value = "";
    hide(uploadProgressWrap);
    uploadProgress.value = 0;
  }
}

async function handleDownload(file, button) {
  setBanner("");
  button.disabled = true;
  try {
    const data = await apiRequest(`/files/${encodeURIComponent(file.fileId)}/download-url`);
    window.location.assign(data.downloadUrl);
  } catch (error) {
    if (!handleAuthError(error)) {
      showToast(toastContainer, error.message || "Could not start download.", "error");
    }
  } finally {
    button.disabled = false;
  }
}

async function handleDeleteConfirm() {
  if (!activeDeleteFile) {
    return;
  }

  const target = activeDeleteFile;
  deleteConfirmBtn.disabled = true;
  try {
    await apiRequest(`/files/${encodeURIComponent(target.fileId)}`, {
      method: "DELETE"
    });
    if (activeShareFile && activeShareFile.fileId === target.fileId) {
      closeShareDialog();
    }
    closeDeleteDialog();
    showToast(toastContainer, `Deleted "${target.fileName}".`, "success");
    await loadFiles();
  } catch (error) {
    closeDeleteDialog();
    if (!handleAuthError(error)) {
      showToast(toastContainer, error.message || "Could not delete file.", "error");
    }
  }
}

async function handleShareSubmit(event) {
  event.preventDefault();
  if (!activeShareFile) {
    return;
  }

  const expiresInHours = Number.parseInt(shareHoursSelect.value, 10);
  const maxDownloads = Number.parseInt(shareMaxDownloadsSelect.value, 10);

  shareSubmitBtn.disabled = true;
  setStatus(shareStatus, "Generating short share link...");

  try {
    const data = await apiRequest(`/files/${encodeURIComponent(activeShareFile.fileId)}/share`, {
      method: "POST",
      body: {
        expiresInHours,
        maxDownloads
      }
    });

    shareUrlOutput.value = data.shareToken
      ? `${window.location.origin}/s#${data.shareToken}`
      : data.shareUrl;
    shareResultMeta.textContent = `Expires ${formatDate(data.expiresAt)} · Up to ${data.maxDownloads} download(s).`;
    show(shareResult);
    setStatus(shareStatus, "Short link ready.", "success");
    showToast(toastContainer, "Share link created.", "success");
  } catch (error) {
    if (!handleAuthError(error)) {
      setStatus(shareStatus, error.message || "Could not create share link.", "error");
    }
  } finally {
    shareSubmitBtn.disabled = false;
  }
}

async function handleCopyShareUrl() {
  const value = shareUrlOutput.value;
  if (!value) {
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
    shareCopyBtn.textContent = "Copied!";
    if (copyResetTimer !== null) {
      window.clearTimeout(copyResetTimer);
    }
    copyResetTimer = window.setTimeout(() => {
      shareCopyBtn.textContent = "Copy";
      copyResetTimer = null;
    }, 1800);
    setStatus(shareStatus, "Share link copied to clipboard.", "success");
    showToast(toastContainer, "Copied share link.", "success");
  } catch {
    shareUrlOutput.select();
    setStatus(shareStatus, "Could not copy automatically. Please copy the selected link.", "error");
  }
}

function wireDropzone() {
  const dragEvents = ["dragenter", "dragover"];
  for (const eventName of dragEvents) {
    dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropzone.classList.add("is-dragover");
    });
  }

  dropzone.addEventListener("dragleave", (event) => {
    event.preventDefault();
    if (!dropzone.contains(event.relatedTarget)) {
      dropzone.classList.remove("is-dragover");
    }
  });

  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-dragover");
    if (event.dataTransfer && event.dataTransfer.files) {
      processFileUploads(event.dataTransfer.files);
    }
  });

  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files.length > 0) {
      processFileUploads(fileInput.files);
    }
  });
}

function wireDialogs() {
  shareCloseBtn.addEventListener("click", closeShareDialog);
  shareDialog.addEventListener("click", (event) => {
    if (event.target === shareDialog) {
      closeShareDialog();
    }
  });
  shareDialog.addEventListener("cancel", () => {
    activeShareFile = null;
  });

  deleteCloseBtn.addEventListener("click", closeDeleteDialog);
  deleteCancelBtn.addEventListener("click", closeDeleteDialog);
  deleteConfirmBtn.addEventListener("click", handleDeleteConfirm);
  deleteDialog.addEventListener("click", (event) => {
    if (event.target === deleteDialog) {
      closeDeleteDialog();
    }
  });
  deleteDialog.addEventListener("cancel", () => {
    activeDeleteFile = null;
  });
}

function init() {
  initThemeToggle();

  let cfg;
  try {
    cfg = getConfig();
  } catch (error) {
    renderLoginView();
    setBanner(error.message, "error");
    return;
  }

  const maxBytes = Number(cfg.maxUploadBytes) || 104857600;
  uploadLimitNote.textContent = `Maximum file size: ${formatBytes(maxBytes)} per file`;

  if (cfg.googleEnabled) {
    show(loginGoogleBtn);
  }
  if (cfg.githubEnabled) {
    show(loginGithubBtn);
  }

  loginCognitoBtn.addEventListener("click", async () => {
    try {
      await startPkceLogin("COGNITO");
    } catch {
      setBanner("Could not start sign-in. Please try again.", "error");
    }
  });

  loginGoogleBtn.addEventListener("click", async () => {
    try {
      await startPkceLogin("Google");
    } catch {
      setBanner("Could not start Google sign-in. Please try again.", "error");
    }
  });

  loginGithubBtn.addEventListener("click", () => {
    startGithubLogin();
  });

  logoutBtn.addEventListener("click", () => {
    logout();
  });

  wireDropzone();
  wireDialogs();

  fileSearch.addEventListener("input", renderFilesTable);
  fileSort.addEventListener("change", renderFilesTable);
  clearSearchBtn.addEventListener("click", () => {
    fileSearch.value = "";
    renderFilesTable();
    fileSearch.focus();
  });

  refreshBtn.addEventListener("click", loadFiles);
  shareForm.addEventListener("submit", handleShareSubmit);
  shareCopyBtn.addEventListener("click", handleCopyShareUrl);

  const session = getSession();
  if (isSessionValid(session)) {
    renderVaultView(session);
    loadFiles();
  } else {
    clearSession();
    renderLoginView();
  }
}

init();
