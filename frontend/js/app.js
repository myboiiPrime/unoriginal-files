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
import { clear, el, formatBytes, formatDate, hide, show } from "./dom.js";

const statusBanner = document.getElementById("status-banner");
const userBar = document.getElementById("user-bar");
const userEmail = document.getElementById("user-email");
const logoutBtn = document.getElementById("logout-btn");

const loginView = document.getElementById("login-view");
const loginCognitoBtn = document.getElementById("login-cognito-btn");
const loginGoogleBtn = document.getElementById("login-google-btn");
const loginGithubBtn = document.getElementById("login-github-btn");

const vaultView = document.getElementById("vault-view");
const uploadLimitNote = document.getElementById("upload-limit-note");
const uploadForm = document.getElementById("upload-form");
const fileInput = document.getElementById("file-input");
const uploadBtn = document.getElementById("upload-btn");
const uploadStatus = document.getElementById("upload-status");

const refreshBtn = document.getElementById("refresh-btn");
const filesEmpty = document.getElementById("files-empty");
const filesTableWrap = document.getElementById("files-table-wrap");
const filesTbody = document.getElementById("files-tbody");

const sharePanel = document.getElementById("share-panel");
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

let activeShareFile = null;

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

function renderLoginView() {
  hide(userBar);
  hide(vaultView);
  hide(sharePanel);
  show(loginView);
  activeShareFile = null;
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

function openSharePanel(file) {
  activeShareFile = file;
  shareFileName.textContent = file.fileName;
  shareUrlOutput.value = "";
  shareResultMeta.textContent = "";
  hide(shareResult);
  setStatus(shareStatus, "");
  show(sharePanel);
  sharePanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function closeSharePanel() {
  activeShareFile = null;
  hide(sharePanel);
  hide(shareResult);
  setStatus(shareStatus, "");
}

function renderFilesTable(files) {
  clear(filesTbody);
  if (!Array.isArray(files) || files.length === 0) {
    hide(filesTableWrap);
    show(filesEmpty);
    return;
  }

  hide(filesEmpty);
  show(filesTableWrap);

  for (const file of files) {
    const tr = el("tr");

    const nameTd = el("td", { className: "file-name-cell", text: file.fileName });
    const sizeTd = el("td", { text: formatBytes(file.size) });
    const expiresTd = el("td", { text: formatDate(file.expiresAt) });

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
    shareBtn.addEventListener("click", () => openSharePanel(file));

    const deleteBtn = el("button", {
      className: "btn btn-danger btn-sm",
      text: "Delete",
      attrs: { type: "button" }
    });
    deleteBtn.addEventListener("click", () => handleDelete(file, deleteBtn));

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
    renderFilesTable(data && Array.isArray(data.files) ? data.files : []);
  } catch (error) {
    if (!handleAuthError(error)) {
      setBanner(error.message || "Could not load files.", "error");
    }
  } finally {
    refreshBtn.disabled = false;
  }
}

async function handleUpload(event) {
  event.preventDefault();
  setBanner("");

  const file = fileInput.files && fileInput.files[0];
  if (!file) {
    setStatus(uploadStatus, "Please select a file to upload.", "error");
    return;
  }

  const cfg = getConfig();
  const maxBytes = Number(cfg.maxUploadBytes) || 104857600;
  if (file.size <= 0) {
    setStatus(uploadStatus, "Empty files cannot be uploaded.", "error");
    return;
  }
  if (file.size > maxBytes) {
    setStatus(uploadStatus, `File exceeds the maximum size of ${formatBytes(maxBytes)}.`, "error");
    return;
  }

  uploadBtn.disabled = true;
  fileInput.disabled = true;

  try {
    setStatus(uploadStatus, "Requesting upload URL...");
    const initData = await apiRequest("/files/upload-url", {
      method: "POST",
      body: {
        fileName: file.name,
        contentType: file.type || "application/octet-stream",
        size: file.size
      }
    });

    setStatus(uploadStatus, "Uploading encrypted file to storage...");
    await uploadToPresignedUrl(initData.uploadUrl, initData.headers, file);

    setStatus(uploadStatus, "Finalizing upload...");
    await apiRequest(`/files/${encodeURIComponent(initData.fileId)}/complete`, {
      method: "POST"
    });

    fileInput.value = "";
    setStatus(uploadStatus, `Uploaded "${file.name}".`, "success");
    await loadFiles();
  } catch (error) {
    if (!handleAuthError(error)) {
      setStatus(uploadStatus, error.message || "Upload failed.", "error");
    }
  } finally {
    uploadBtn.disabled = false;
    fileInput.disabled = false;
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
      setBanner(error.message || "Could not start download.", "error");
    }
  } finally {
    button.disabled = false;
  }
}

async function handleDelete(file, button) {
  const confirmed = window.confirm(`Delete "${file.fileName}" and revoke all share links?`);
  if (!confirmed) {
    return;
  }

  setBanner("");
  button.disabled = true;
  try {
    await apiRequest(`/files/${encodeURIComponent(file.fileId)}`, {
      method: "DELETE"
    });
    if (activeShareFile && activeShareFile.fileId === file.fileId) {
      closeSharePanel();
    }
    setBanner(`Deleted "${file.fileName}".`, "success");
    await loadFiles();
  } catch (error) {
    if (!handleAuthError(error)) {
      setBanner(error.message || "Could not delete file.", "error");
    }
  } finally {
    button.disabled = false;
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
  setStatus(shareStatus, "Generating share link...");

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
    setStatus(shareStatus, "Share link created.", "success");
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
    setStatus(shareStatus, "Share link copied to clipboard.", "success");
  } catch {
    shareUrlOutput.select();
    setStatus(shareStatus, "Could not copy automatically. Please copy the selected link.", "error");
  }
}

function init() {
  let cfg;
  try {
    cfg = getConfig();
  } catch (error) {
    renderLoginView();
    setBanner(error.message, "error");
    return;
  }

  const maxBytes = Number(cfg.maxUploadBytes) || 104857600;
  uploadLimitNote.textContent = `Maximum file size: ${formatBytes(maxBytes)}`;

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

  uploadForm.addEventListener("submit", handleUpload);
  refreshBtn.addEventListener("click", loadFiles);
  shareCloseBtn.addEventListener("click", closeSharePanel);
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
