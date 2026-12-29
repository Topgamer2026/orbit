const status = document.getElementById("loginStatus");
const errorMessages = {
  google_not_configured: "Google sign-in is not configured on the server yet.",
  oauth_failed: "Sign-in could not be completed. Please try again.",
  oauth_denied: "Sign-in was cancelled or denied. You can try again.",
  session_expired: "Your sign-in session expired. Please try again.",
  email_failed: "That sign-in link is invalid or expired. Request a new link and try again."
};
const error = new URLSearchParams(window.location.search).get("error");
if (error && errorMessages[error]) {
  status.textContent = errorMessages[error];
  status.hidden = false;
  status.classList.add("error");
}

document.getElementById("emailSignInForm").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  const email = new FormData(form).get("email").trim();
  submitButton.disabled = true;
  status.hidden = true;
  status.classList.remove("error");

  try {
    const response = await fetch("/api/email-sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
      cache: "no-store"
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not send a sign-in link.");
    status.textContent = "If that address can sign in, a secure link is on its way. Check your inbox, including spam.";
    status.hidden = false;
    form.reset();
  } catch (error) {
    status.textContent = error.message || "Could not send a sign-in link. Please try again.";
    status.hidden = false;
    status.classList.add("error");
  } finally {
    submitButton.disabled = false;
  }
});
