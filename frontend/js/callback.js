import {
  clearPkce,
  exchangeCognitoCode,
  exchangeGithubCode,
  loadPkce
} from "./auth.js";
import { hide, initThemeToggle, show } from "./dom.js";

const spinnerEl = document.getElementById("callback-spinner");
const titleEl = document.getElementById("callback-title");
const messageEl = document.getElementById("callback-message");
const actionsEl = document.getElementById("callback-actions");

const GITHUB_ERROR_MESSAGES = Object.freeze({
  access_denied: "GitHub sign-in was cancelled.",
  invalid_state: "Sign-in session expired or did not match. Please try again.",
  no_verified_email: "Your GitHub account needs a primary, verified email address.",
  account_exists: "An account with this email already exists using a different sign-in method.",
  github_login_failed: "GitHub sign-in failed. Please try again."
});

function showError(message) {
  hide(spinnerEl);
  titleEl.textContent = "Sign in failed";
  messageEl.textContent = message;
  messageEl.className = "status-text status-text-error";
  show(actionsEl);
}

async function handleCallback() {
  initThemeToggle();

  const queryParams = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(window.location.hash.slice(1));

  // Immediately scrub query parameters and fragment before any network call completes.
  window.history.replaceState(null, "", "/callback.html");

  const githubError = hashParams.get("github_error");
  if (githubError) {
    clearPkce();
    const friendly = Object.prototype.hasOwnProperty.call(GITHUB_ERROR_MESSAGES, githubError)
      ? GITHUB_ERROR_MESSAGES[githubError]
      : GITHUB_ERROR_MESSAGES.github_login_failed;
    showError(friendly);
    return;
  }

  const githubCode = hashParams.get("github_code");
  if (githubCode) {
    clearPkce();
    try {
      await exchangeGithubCode(githubCode);
      window.location.replace("/");
    } catch (error) {
      showError(error.message || GITHUB_ERROR_MESSAGES.github_login_failed);
    }
    return;
  }

  const oauthError = queryParams.get("error");
  if (oauthError) {
    clearPkce();
    showError("Sign-in was cancelled or denied. Please try again.");
    return;
  }

  const code = queryParams.get("code");
  const state = queryParams.get("state");
  const pkce = loadPkce();
  clearPkce();

  if (!code || !state) {
    showError("No authorization response was found. Please sign in again.");
    return;
  }

  if (!pkce || typeof pkce.state !== "string" || typeof pkce.verifier !== "string" || pkce.state !== state) {
    showError("Sign-in verification failed because the state did not match. Please try again.");
    return;
  }

  try {
    await exchangeCognitoCode(code, pkce.verifier);
    window.location.replace("/");
  } catch (error) {
    showError(error.message || "Could not complete sign-in. Please try again.");
  }
}

handleCallback();
