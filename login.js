const status = document.getElementById("loginStatus");
const errorMessages = {
  google_not_configured: "Google sign-in is not configured on the server yet.",
  onshape_not_configured: "Onshape sign-in is not configured on the server yet.",
  oauth_failed: "Sign-in could not be completed. Please try again.",
  oauth_denied: "Sign-in was cancelled or denied. You can try again.",
  session_expired: "That sign-in link expired or was already used. Start a fresh sign-in from the login page."
};
function setStatus(message, isError = false) {
  status.textContent = message;
  status.hidden = false;
  status.classList.toggle("error", isError);
}

const query = new URLSearchParams(window.location.search);
const error = query.get("error");
if (error === "oauth_failed" && query.has("oauth_stage")) {
  const stage = query.get("oauth_stage");
  const detail = (query.get("oauth_detail") || "").trim();
  const stageLabel = stage === "profile lookup"
    ? "loading your Onshape profile"
    : stage === "callback"
      ? "receiving Onshape's response"
      : "exchanging the authorization code";
  setStatus(
    `Onshape sign-in failed while ${stageLabel}.${detail ? ` ${detail}` : ""}`,
    true
  );
} else if (error === "oauth_denied") {
  const providerError =
    (query.get("provider_error") || "").trim();
  const providerDescription =
    (query.get("provider_description") || "").trim();
  if (providerDescription) {
    setStatus(
      `Onshape authorization was rejected: ${providerDescription}`,
      true
    );
  } else if (providerError && providerError !== "access_denied") {
    setStatus(
      `Onshape authorization was rejected (${providerError}). Please try again.`,
      true
    );
  } else {
    setStatus(errorMessages.oauth_denied, true);
  }
} else if (error && errorMessages[error]) {
  setStatus(errorMessages[error], true);
} else if (query.get("verified") === "1") {
  setStatus("Email verified. Sign in with your email and password.");
}

const emailAuthForm = document.getElementById("emailAuthForm");
const emailLoginButton = document.getElementById("emailLoginButton");
const emailSignupButton = document.getElementById("emailSignupButton");

async function submitEmailAuth(action) {
  if (!emailAuthForm.reportValidity()) return;

  document.getElementById("emailPassword").autocomplete =
    action === "signup" ? "new-password" : "current-password";
  emailLoginButton.disabled = true;
  emailSignupButton.disabled = true;
  try {
    const response = await fetch(`/auth/email/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: document.getElementById("emailAddress").value,
        password: document.getElementById("emailPassword").value
      }),
      cache: "no-store"
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Email authentication failed (HTTP ${response.status}).`);
    }

    if (action === "signup") {
      emailAuthForm.reset();
      setStatus(data.message || "Check your email for a verification link.");
      return;
    }

    window.location.assign("/");
  } catch (requestError) {
    setStatus(
      requestError.message || "Email authentication could not be completed.",
      true
    );
  } finally {
    emailLoginButton.disabled = false;
    emailSignupButton.disabled = false;
  }
}

emailAuthForm.addEventListener("submit", event => {
  event.preventDefault();
  submitEmailAuth("login");
});
emailSignupButton.addEventListener("click", () => submitEmailAuth("signup"));
