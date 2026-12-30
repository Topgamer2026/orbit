const ONSHAPE = {
  clientId: process.env.ONSHAPE_CLIENT_ID,
  clientSecret: process.env.ONSHAPE_CLIENT_SECRET,
  authorizationEndpoint:
    "https://oauth.onshape.com/oauth/authorize",
  tokenEndpoint:
    "https://oauth.onshape.com/oauth/token"
};
const status = document.getElementById("loginStatus");
const errorMessages = {
  google_not_configured: "Google sign-in is not configured on the server yet.",
  onshape_not_configured: "Onshape sign-in is not configured on the server yet.",
  oauth_failed: "Sign-in could not be completed. Please try again.",
  oauth_denied: "Sign-in was cancelled or denied. You can try again.",
  session_expired: "Your sign-in session expired. Please try again."
};
const error = new URLSearchParams(window.location.search).get("error");
if (error && errorMessages[error]) {
  status.textContent = errorMessages[error];
  status.hidden = false;
  status.classList.add("error");
}
