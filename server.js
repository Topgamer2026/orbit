const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Tunnel, bin: cloudflaredBin, install: installCloudflared } =
  require("cloudflared");

// ========================================
// CONFIGURATION
// ========================================

const PORT = Number(process.env.PORT) || 3000;
const CLOUDFLARED_ENABLED =
  !["0", "false", "no", "off"].includes(
    (process.env.CLOUDFLARED_ENABLED || "").toLowerCase()
  );
const CLOUDFLARED_MIN_VERSION =
  process.env.CLOUDFLARED_MIN_VERSION || "2026.12.2";

const PUBLIC_ORIGIN = (
  process.env.PUBLIC_ORIGIN ||
  "https://orbit-7fyk.onrender.com"
).replace(/\/$/, "");

const secureCookies = PUBLIC_ORIGIN.startsWith("https://");

const KILO_MODEL =
  process.env.KILO_MODEL || "kilo-auto/free";
const KILO_API_BASE =
  "https://ai-gateway.kilo.ai/api/v1";
const KILO_MAX_MESSAGES = 20;
const KILO_DEFAULT_MAX_TOKENS = 4096;
const KILO_MODEL_CACHE_MS = 5 * 60 * 1000;
let cachedFreeKiloModels = [];
let cachedFreeKiloModelsAt = 0;
const SUPABASE = {
  url: (process.env.SUPABASE_URL || "").replace(/\/+$/, ""),
  apiKey:
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    ""
};

// ========================================
// GOOGLE AUTHENTICATION
// ========================================

const GOOGLE = {
  clientId: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  authorizationEndpoint:
    "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint:
    "https://oauth2.googleapis.com/token",
  userInfoEndpoint:
    "https://openidconnect.googleapis.com/v1/userinfo",
  scope: "openid email profile"
};

// ========================================
// ONSHAPE AUTHENTICATION
// ========================================

const ONSHAPE = {
  clientId: (process.env.ONSHAPE_CLIENT_ID || "").trim(),
  clientSecret:
    (
      process.env.ONSHAPE_CLIENT_SECRET ||
      process.env.ONSHAPE_SECRET_KEY ||
      ""
    ).trim(),
  authorizationEndpoint:
    "https://oauth.onshape.com/oauth/authorize",
  tokenEndpoint:
    "https://oauth.onshape.com/oauth/token",
  userInfoEndpoint:
    "https://cad.onshape.com/api/users/sessioninfo",
  scope:
    (process.env.ONSHAPE_SCOPE || "").trim() ||
    "OAuth2ReadPII OAuth2Read OAuth2Write"
};

const ONSHAPE_CALLBACK =
  (
    process.env.ONSHAPE_REDIRECT_URI ||
    process.env.ONSHAPE_CALLBACK_URL ||
    `${PUBLIC_ORIGIN}/auth/onshape/callback`
  ).trim().replace(/\/$/, "");

// ========================================
// SESSION STORAGE
// ========================================

const oauthStates = new Map();
const sessions = new Map();

const SESSION_MAX_AGE_MS =
  7 * 24 * 60 * 60 * 1000;

// ========================================
// PUBLIC FILES
// ========================================

const PUBLIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/login.html": ["login.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/script.js": ["script.js", "text/javascript; charset=utf-8"],
  "/login.js": ["login.js", "text/javascript; charset=utf-8"]
};

// ========================================
// HELPERS
// ========================================

function redirect(response, location) {
  response.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store"
  });
  response.end();
}

function cookieValue(request, name) {
  const cookies = request.headers.cookie || "";

  for (const part of cookies.split(";")) {
    const separator = part.indexOf("=");

    if (
      separator >= 0 &&
      part.slice(0, separator).trim() === name
    ) {
      try {
        return decodeURIComponent(
          part.slice(separator + 1).trim()
        );
      } catch {
        return "";
      }
    }
  }

  return "";
}

function getSession(request) {
  const token = cookieValue(request, "orbit_session");
  const session = sessions.get(token);

  if (!session) return null;

  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }

  return session;
}

function sessionCookie(token, maxAge) {
  return (
    `orbit_session=${encodeURIComponent(token)}; ` +
    `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}` +
    (secureCookies ? "; Secure" : "")
  );
}

function createSession(response, provider, user, extra = {}) {
  const sessionToken = crypto
    .randomBytes(32)
    .toString("hex");

  sessions.set(sessionToken, {
    provider,
    user,
    ...extra,
    expiresAt: Date.now() + SESSION_MAX_AGE_MS
  });

  response.writeHead(302, {
    Location: "/",
    "Set-Cookie": sessionCookie(
      sessionToken,
      SESSION_MAX_AGE_MS / 1000
    ),
    "Cache-Control": "no-store"
  });

  response.end();
}

function isSupabaseConfigured() {
  if (!SUPABASE.url || !SUPABASE.apiKey) return false;

  try {
    const url = new URL(SUPABASE.url);
    return url.protocol === "https:" ||
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

async function handleSupabaseEmailAuth(request, response, action) {
  if (!isSupabaseConfigured()) {
    sendJson(response, 503, {
      error:
        "Email sign-in is not configured. Set SUPABASE_URL and " +
        "SUPABASE_ANON_KEY (or SUPABASE_PUBLISHABLE_KEY) on the server."
    });
    return;
  }

  try {
    const body = await readJson(request);
    const email =
      typeof body.email === "string" ? body.email.trim() : "";
    const password =
      typeof body.password === "string" ? body.password : "";

    if (
      !email ||
      email.length > 320 ||
      !password ||
      password.length < 8 ||
      password.length > 128
    ) {
      sendJson(response, 400, {
        error:
          "Enter a valid email address and a password between 8 and 128 characters."
      });
      return;
    }

    const endpoint = action === "signup"
      ? new URL(`${SUPABASE.url}/auth/v1/signup`)
      : new URL(`${SUPABASE.url}/auth/v1/token?grant_type=password`);

    if (action === "signup") {
      endpoint.searchParams.set(
        "redirect_to",
        `${PUBLIC_ORIGIN}/login.html?verified=1`
      );
    }

    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        apikey: SUPABASE.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(15000)
    });

    const result = await upstream.json();
    if (!upstream.ok) {
      const error =
        result.msg ||
        result.message ||
        result.error_description ||
        result.error ||
        "Supabase could not complete email authentication.";
      const status = upstream.status === 429
        ? 429
        : upstream.status >= 500
          ? 502
          : 400;
      sendJson(response, status, { error });
      return;
    }

    if (action === "signup") {
      if (result.access_token || result.session) {
        sendJson(response, 503, {
          error:
            "Email confirmation is disabled in Supabase. Enable Confirm email before allowing signup."
        });
        return;
      }

      sendJson(response, 200, {
        message:
          "If this email can be registered, Supabase will send a verification link."
      });
      return;
    }

    const user = result.user;
    if (
      !user ||
      typeof user.id !== "string" ||
      !user.id ||
      !result.access_token
    ) {
      sendJson(response, 502, {
        error: "Supabase returned an invalid sign-in response."
      });
      return;
    }

    if (!user.email_confirmed_at && !user.confirmed_at) {
      sendJson(response, 403, {
        error: "Verify your email before signing in."
      });
      return;
    }

    const userEmail =
      typeof user.email === "string" ? user.email : email;
    createSession(response, "supabase", {
      id: user.id,
      email: userEmail,
      name:
        user.user_metadata?.full_name ||
        user.user_metadata?.name ||
        userEmail
    });
  } catch (error) {
    if (response.headersSent) return;
    const status = Number.isInteger(error.status)
      ? error.status
      : 502;
    sendJson(response, status, {
      error: status < 500
        ? error.message
        : "Supabase email authentication is temporarily unavailable."
    });
  }
}

// ========================================
// GOOGLE OAUTH START
// ========================================

async function handleGoogleStart(response) {
  if (
    !GOOGLE.clientId ||
    !GOOGLE.clientSecret ||
    !PUBLIC_ORIGIN
  ) {
    redirect(
      response,
      "/login.html?error=google_not_configured"
    );
    return;
  }

  const state = crypto.randomBytes(32).toString("hex");

  oauthStates.set(state, {
    provider: "google",
    expiresAt: Date.now() + 10 * 60 * 1000
  });

  const url = new URL(GOOGLE.authorizationEndpoint);

  url.search = new URLSearchParams({
    client_id: GOOGLE.clientId,
    redirect_uri:
      `${PUBLIC_ORIGIN}/auth/google/callback`,
    response_type: "code",
    scope: GOOGLE.scope,
    state
  }).toString();

  redirect(response, url.toString());
}

// ========================================
// GOOGLE OAUTH CALLBACK
// ========================================

async function handleGoogleCallback(requestUrl, response) {
  const state =
    requestUrl.searchParams.get("state") || "";

  const savedState = oauthStates.get(state);

  oauthStates.delete(state);

  if (
    !savedState ||
    savedState.provider !== "google" ||
    savedState.expiresAt <= Date.now()
  ) {
    redirect(
      response,
      "/login.html?error=session_expired"
    );
    return;
  }

  if (requestUrl.searchParams.has("error")) {
    redirect(
      response,
      "/login.html?error=oauth_denied"
    );
    return;
  }

  const code = requestUrl.searchParams.get("code");

  if (!code) {
    redirect(
      response,
      "/login.html?error=oauth_failed"
    );
    return;
  }

  try {
    const tokenResponse = await fetch(
      GOOGLE.tokenEndpoint,
      {
        method: "POST",
        headers: {
          "Content-Type":
            "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          client_id: GOOGLE.clientId,
          client_secret: GOOGLE.clientSecret,
          code,
          grant_type: "authorization_code",
          redirect_uri:
            `${PUBLIC_ORIGIN}/auth/google/callback`
        }),
        signal: AbortSignal.timeout(15000)
      }
    );

    const tokenData = await tokenResponse.json();

    if (
      !tokenResponse.ok ||
      typeof tokenData.access_token !== "string"
    ) {
      throw new Error("Google token exchange failed");
    }

    const profileResponse = await fetch(
      GOOGLE.userInfoEndpoint,
      {
        headers: {
          Authorization:
            `Bearer ${tokenData.access_token}`
        },
        signal: AbortSignal.timeout(15000)
      }
    );

    const profile = await profileResponse.json();

    if (
      !profileResponse.ok ||
      typeof profile.sub !== "string"
    ) {
      throw new Error(
        "Google profile request failed"
      );
    }

    const email =
      profile.email || profile.preferred_username;

    if (typeof email !== "string" || !email) {
      throw new Error(
        "Google did not return an email address"
      );
    }

    createSession(response, "google", {
      id: profile.sub,
      email,
      name: profile.name || email
    });

  } catch (error) {
    console.error(
      "Google authentication failed:",
      error.message
    );

    redirect(
      response,
      "/login.html?error=oauth_failed"
    );
  }
}

// ========================================
// ONSHAPE OAUTH START
// ========================================

async function handleOnshapeStart(request, response) {
  if (
    !ONSHAPE.clientId ||
    !ONSHAPE.clientSecret ||
    !PUBLIC_ORIGIN
  ) {
    redirect(
      response,
      "/login.html?error=onshape_not_configured"
    );
    return;
  }

  const state = crypto.randomBytes(32).toString("hex");

  oauthStates.set(state, {
    provider: "onshape",
    sessionToken: getSession(request)
      ? cookieValue(request, "orbit_session")
      : null,
    expiresAt: Date.now() + 10 * 60 * 1000
  });

  const url = new URL(
    ONSHAPE.authorizationEndpoint
  );

  url.search = new URLSearchParams({
    response_type: "code",
    client_id: ONSHAPE.clientId,
    redirect_uri: ONSHAPE_CALLBACK,
    scope: ONSHAPE.scope,
    state
  }).toString();

  redirect(response, url.toString());
}

// ========================================
// ONSHAPE OAUTH CALLBACK
// ========================================

async function handleOnshapeCallback(requestUrl, response) {
  const state =
    requestUrl.searchParams.get("state") || "";

  const savedState = oauthStates.get(state);

  oauthStates.delete(state);

  if (
    !savedState ||
    savedState.provider !== "onshape" ||
    savedState.expiresAt <= Date.now()
  ) {
    redirect(
      response,
      "/login.html?error=session_expired"
    );
    return;
  }

  if (requestUrl.searchParams.has("error")) {
    const providerError =
      requestUrl.searchParams.get("error") || "rejected";
    const providerDescription =
      (requestUrl.searchParams.get("error_description") || "")
        .trim()
        .slice(0, 240);
    console.warn(
      "Onshape OAuth callback returned an error:",
      providerError,
      providerDescription || "(no description)"
    );
    const loginParams = new URLSearchParams({
      error: "oauth_denied",
      provider_error: providerError
    });
    if (providerDescription) {
      loginParams.set(
        "provider_description",
        providerDescription
      );
    }
    redirect(
      response,
      `/login.html?${loginParams.toString()}`
    );
    return;
  }

  const code = requestUrl.searchParams.get("code");

  if (!code) {
    console.warn(
      "Onshape OAuth callback did not include an authorization code."
    );
    redirect(
      response,
      "/login.html?error=oauth_failed&oauth_stage=callback"
    );
    return;
  }

  let oauthStage = "token exchange";

  try {
    const tokenResponse = await fetch(
      ONSHAPE.tokenEndpoint,
      {
        method: "POST",
        headers: {
          "Content-Type":
            "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: ONSHAPE.clientId,
          client_secret: ONSHAPE.clientSecret,
          redirect_uri: ONSHAPE_CALLBACK
        }),
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!tokenResponse.ok) {
      const responseBody = await tokenResponse.text();
      let providerError = "";
      let providerDescription = "";
      try {
        const errorData = JSON.parse(responseBody);
        providerError =
          typeof errorData.error === "string"
            ? errorData.error
            : "";
        providerDescription =
          typeof errorData.error_description === "string"
            ? errorData.error_description
            : "";
      } catch {
        providerDescription = responseBody;
      }
      throw new Error(
        [
          `Token exchange HTTP ${tokenResponse.status}`,
          providerError,
          providerDescription
        ].filter(Boolean).join(": ").slice(0, 240)
      );
    }

    const tokenData = await tokenResponse.json();

    if (
      typeof tokenData.access_token !== "string" ||
      !tokenData.access_token
    ) {
      throw new Error(
        "Onshape did not return an access token"
      );
    }

    oauthStage = "profile lookup";
    const profileResponse = await fetch(
      ONSHAPE.userInfoEndpoint,
      {
        headers: {
          Authorization:
            `Bearer ${tokenData.access_token}`,
          Accept: "application/json"
        },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!profileResponse.ok) {
      throw new Error(
        `Profile lookup HTTP ${profileResponse.status}`
      );
    }

    const profile = await profileResponse.json();

    if (
      !profile ||
      typeof profile.id !== "string" ||
      !profile.id
    ) {
      throw new Error(
        "Onshape did not return a valid user ID"
      );
    }

    const email =
      typeof profile.email === "string"
        ? profile.email
        : "";

    const name =
      [profile.firstName, profile.lastName]
        .filter(value => typeof value === "string")
        .join(" ")
        .trim() ||
      email ||
      "Onshape User";

    const onshapeConnection = {
      user: {
        id: profile.id,
        email,
        name
      },
      accessToken: tokenData.access_token,
      refreshToken:
        typeof tokenData.refresh_token === "string"
          ? tokenData.refresh_token
          : null,
      expiresAt: Date.now() +
        (Number(tokenData.expires_in) > 0
          ? Number(tokenData.expires_in)
          : 3600) * 1000
    };
    const existingSession = savedState.sessionToken
      ? sessions.get(savedState.sessionToken)
      : null;

    if (existingSession && existingSession.expiresAt > Date.now()) {
      existingSession.onshape = onshapeConnection;
      redirect(response, "/");
      return;
    }

    createSession(response, "onshape", {
      id: profile.id,
      email,
      name
    }, {
      onshape: onshapeConnection
    });

  } catch (error) {
    console.error(
      `Onshape authentication failed during ${oauthStage}:`,
      error.message
    );

    const loginParams = new URLSearchParams({
      error: "oauth_failed",
      oauth_stage: oauthStage
    });
    if (error.message) {
      loginParams.set("oauth_detail", error.message.slice(0, 240));
    }
    redirect(response, `/login.html?${loginParams.toString()}`);
  }
}

async function getOnshapeAccessToken(connection) {
  if (
    connection.accessToken &&
    connection.expiresAt > Date.now() + 30_000
  ) {
    return connection.accessToken;
  }

  if (!connection.refreshToken) {
    connection.accessToken = null;
    throw new Error("Onshape authorization expired. Reconnect Onshape.");
  }

  const response = await fetch(ONSHAPE.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: connection.refreshToken,
      client_id: ONSHAPE.clientId,
      client_secret: ONSHAPE.clientSecret
    }),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    connection.accessToken = null;
    if ([400, 401, 403].includes(response.status)) {
      connection.refreshToken = null;
    }
    throw new Error(`Onshape token refresh failed (HTTP ${response.status}).`);
  }

  const tokenData = await response.json();
  if (typeof tokenData.access_token !== "string" || !tokenData.access_token) {
    throw new Error("Onshape did not return a refreshed access token.");
  }

  connection.accessToken = tokenData.access_token;
  connection.expiresAt = Date.now() +
    (Number(tokenData.expires_in) > 0
      ? Number(tokenData.expires_in)
      : 3600) * 1000;
  if (typeof tokenData.refresh_token === "string") {
    connection.refreshToken = tokenData.refresh_token;
  }
  return connection.accessToken;
}

async function createOnshapeDocument(request, response, session) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    sendJson(response, 405, { error: "Use POST to create an Onshape document." });
    return;
  }

  let body;
  try {
    body = await readJson(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message });
    return;
  }

  const name = typeof body?.name === "string"
    ? body.name.trim()
    : "";
  if (!name || name.length > 100) {
    sendJson(response, 400, {
      error: "Document names must be between 1 and 100 characters."
    });
    return;
  }

  const connection = session.onshape;
  if (!connection) {
    sendJson(response, 409, {
      error: "Connect your Onshape account before creating a document."
    });
    return;
  }

  try {
    const accessToken = await getOnshapeAccessToken(connection);
    const onshapeResponse = await fetch(
      "https://cad.onshape.com/api/documents",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify({ name }),
        signal: AbortSignal.timeout(20000)
      }
    );

    if (!onshapeResponse.ok) {
      if ([401, 403].includes(onshapeResponse.status)) {
        connection.accessToken = null;
        connection.refreshToken = null;
        throw new Error("Onshape authorization was rejected. Reconnect and approve document access.");
      }
      throw new Error(`Onshape document creation failed (HTTP ${onshapeResponse.status}).`);
    }

    const document = await onshapeResponse.json();
    const documentId =
      document?.id || document?.document?.id;
    let workspaceId =
      document?.defaultWorkspace?.id ||
      document?.workspace?.id ||
      document?.defaultWorkspaceId;

    if (typeof documentId !== "string" || !documentId) {
      throw new Error("Onshape returned an invalid document response.");
    }

    if (!workspaceId) {
      const workspaceResponse = await fetch(
        `https://cad.onshape.com/api/documents/${encodeURIComponent(documentId)}/workspaces`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json"
          },
          signal: AbortSignal.timeout(15000)
        }
      );
      if (!workspaceResponse.ok) {
        throw new Error(`Onshape workspace lookup failed (HTTP ${workspaceResponse.status}).`);
      }
      const workspaces = await workspaceResponse.json();
      workspaceId = Array.isArray(workspaces)
        ? workspaces[0]?.id
        : workspaces?.items?.[0]?.id;
    }

    if (typeof workspaceId !== "string" || !workspaceId) {
      throw new Error("Onshape returned a document without a workspace.");
    }

    sendJson(response, 201, {
      url: `https://cad.onshape.com/documents/${encodeURIComponent(documentId)}/w/${encodeURIComponent(workspaceId)}`
    });
  } catch (error) {
    console.error("Onshape document creation failed:", error.message);
    sendJson(response, 502, {
      error: error.message || "Could not create an Onshape document."
    });
  }
}

const MAX_BODY_BYTES = 2000000;
const MAX_MESSAGE_CHARS = 200000;
const MAX_TOTAL_CHARS = 1000000;

if (!/^[a-zA-Z0-9._:/-]+$/.test(KILO_MODEL)) {
  throw new Error(
    "KILO_MODEL contains invalid characters."
  );
}

// ========================================
// SECURITY HEADERS
// ========================================

function setSecurityHeaders(response) {
  response.setHeader(
    "X-Content-Type-Options",
    "nosniff"
  );

  response.setHeader(
    "Referrer-Policy",
    "no-referrer"
  );

  response.setHeader(
    "X-Frame-Options",
    "DENY"
  );

  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; " +
    "script-src 'self'; " +
    "style-src 'self'; " +
    "img-src 'self' data:; " +
    "connect-src 'self'; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "frame-ancestors 'none'"
  );
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type":
      "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });

  response.end(JSON.stringify(data));
}

// ========================================
// JSON REQUEST HANDLING
// ========================================

async function readJson(request) {
  const contentType =
    request.headers["content-type"] || "";

  if (
    !contentType
      .toLowerCase()
      .includes("application/json")
  ) {
    throw Object.assign(
      new Error("Expected a JSON request."),
      { status: 415 }
    );
  }

  const declaredLength = Number(
    request.headers["content-length"] || 0
  );

  if (declaredLength > MAX_BODY_BYTES) {
    throw Object.assign(
      new Error("Request is too large."),
      { status: 413 }
    );
  }

  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;

    if (size > MAX_BODY_BYTES) {
      throw Object.assign(
        new Error("Request is too large."),
        { status: 413 }
      );
    }

    chunks.push(chunk);
  }

  try {
    return JSON.parse(
      Buffer.concat(chunks).toString("utf8")
    );
  } catch {
    throw Object.assign(
      new Error("Invalid JSON."),
      { status: 400 }
    );
  }
}

// ========================================
// MESSAGE VALIDATION
// ========================================

function validateMessages(body) {
  if (
    !body ||
    !Array.isArray(body.messages) ||
    body.messages.length < 1
  ) {
    throw Object.assign(
      new Error("Send at least one message."),
      { status: 400 }
    );
  }

  const messages = [];
  let totalChars = 0;

  for (const item of body.messages) {
    if (
      !item ||
      !["user", "assistant"].includes(item.role) ||
      typeof item.content !== "string"
    ) {
      throw Object.assign(
        new Error(
          "Each message needs a valid role and text."
        ),
        { status: 400 }
      );
    }

    const text = item.content.trim();
    const image = item.image;

    if (
      !text ||
      text.length > MAX_MESSAGE_CHARS
    ) {
      throw Object.assign(
        new Error(
          "A message is empty or too long."
        ),
        { status: 400 }
      );
    }

    totalChars += text.length;

    if (totalChars > MAX_TOTAL_CHARS) {
      throw Object.assign(
        new Error("Conversation is too long."),
        { status: 400 }
      );
    }

    if (
      image !== undefined &&
      (
        item.role !== "user" ||
        typeof image !== "string" ||
        image.length > 1_800_000 ||
        !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)
      )
    ) {
      throw Object.assign(
        new Error("The attached image is invalid or too large."),
        { status: 400 }
      );
    }

    messages.push({
      role:
        item.role === "assistant"
          ? "model"
          : "user",
      text,
      image
    });
  }

  if (messages.at(-1).role !== "user") {
    throw Object.assign(
      new Error(
        "The latest message must be from the user."
      ),
      { status: 400 }
    );
  }

  return messages;
}

// ========================================
// AI SYSTEM PROMPTS
// ========================================

function systemPrompt(mode) {
  const prompts = {
    general:
      "You are a helpful, clear assistant. " +
      "Be accurate and say when you are uncertain.",

    coding:
      "You are an expert programming assistant. " +
      "When requirements are clear, provide complete, " +
      "runnable code and include every necessary file. " +
      "Explain assumptions and important setup details. " +
      "Never claim code was tested unless it was.",

    "ftc-java":
      "You are an FTC robotics programming assistant. " +
      "Provide complete Java examples when possible, " +
      "identify hardware-name and SDK assumptions, " +
      "and emphasize safe robot testing. " +
      "Do not claim code was tested on hardware.",

    cad:
      "You are a CAD model generator. Create real editable geometry, not only instructions. " +
      "When the Onshape creation tool is available, use it for requests that can be represented " +
      "as a single solid formed by extruding a closed polygon profile, choosing reasonable " +
      "millimeter dimensions if needed. " +
      "After a successful Onshape tool call, include its exact URL and dimensions in your answer. " +
      "The tool creates a new Onshape document with an editable sketch and extrude. " +
      "If a request needs geometry beyond a straight polygon extrusion, be honest about this limit " +
      "and provide an OpenSCAD source model in one fenced ```scad block. " +
      "Never claim Onshape geometry was created unless the tool succeeded."
  };

  return prompts[mode] || prompts.general;
}

// ========================================
// KILO KEYLESS FREE INFERENCE
// ========================================

async function getFreeKiloModels() {
  if (
    cachedFreeKiloModelsAt &&
    Date.now() - cachedFreeKiloModelsAt < KILO_MODEL_CACHE_MS
  ) {
    return cachedFreeKiloModels;
  }

  const response = await fetch(`${KILO_API_BASE}/models`, {
    headers: {
      Authorization: "Bearer anonymous",
      Accept: "application/json",
      "User-Agent": "Orbit AI Workspace",
      "X-KILOCODE-EDITORNAME": "Orbit"
    },
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    throw new Error(`Kilo model list request failed (HTTP ${response.status}).`);
  }

  const result = await response.json();
  if (!Array.isArray(result.data)) {
    throw new Error("Kilo returned an invalid model list.");
  }

  const models = result.data
    .filter(model =>
      model &&
      model.isFree === true &&
      typeof model.id === "string" &&
      /^[a-zA-Z0-9._:/-]+$/.test(model.id)
    )
    .map(model => ({
      id: model.id,
      name: typeof model.name === "string" && model.name.trim()
        ? model.name.trim()
        : model.id,
      maxTokens:
        Number.isSafeInteger(model.max_completion_tokens) &&
        model.max_completion_tokens > 0
          ? Math.min(
              model.max_completion_tokens,
              KILO_DEFAULT_MAX_TOKENS
            )
          : KILO_DEFAULT_MAX_TOKENS
    }));

  if (!models.some(model => model.id === "kilo-auto/free")) {
    models.unshift({
      id: "kilo-auto/free",
      name: "Kilo Auto Free",
      maxTokens: KILO_DEFAULT_MAX_TOKENS
    });
  }

  cachedFreeKiloModels = models;
  cachedFreeKiloModelsAt = Date.now();
  return models;
}

async function requestKilo(messages, model, maxTokens, options = {}) {
  return fetch(
    `${KILO_API_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer anonymous",
        "User-Agent": "Orbit AI Workspace",
        "X-KILOCODE-EDITORNAME": "Orbit"
      },
      body: JSON.stringify({
        model,
        messages,
        max_completion_tokens: maxTokens,
        stream: options.stream !== false,
        ...(options.tools ? { tools: options.tools, tool_choice: "auto" } : {})
      }),
      signal: AbortSignal.timeout(45000)
    }
  );
}

const ONSHAPE_CAD_TOOLS = [{
  type: "function",
  function: {
    name: "onshape_create_extrusion",
    description:
      "Create a new editable Onshape document containing a closed polygon sketch and an extruded solid. " +
      "Use for one-piece models whose side profile can be drawn as a polygon; dimensions are millimeters.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "Short descriptive document name." },
        profile_points_mm: {
          type: "array",
          minItems: 3,
          maxItems: 32,
          description: "Counterclockwise closed profile vertices [[x, y], ...], in millimeters.",
          items: {
            type: "array",
            minItems: 2,
            maxItems: 2,
            items: { type: "number" }
          }
        },
        height_mm: { type: "number", description: "Extrusion height, 1 to 1000 mm." }
      },
      required: ["name", "profile_points_mm", "height_mm"]
    }
  }
}];

function assertOnshapeSuccess(response, label, details) {
  if (response.ok) return;
  const suffix = details ? `: ${details.slice(0, 300)}` : "";
  throw new Error(`${label} failed (HTTP ${response.status})${suffix}`);
}

async function createOnshapeExtrusion(session, args) {
  const name = typeof args.name === "string" ? args.name.trim().slice(0, 80) : "";
  const points = args.profile_points_mm;
  if (
    !name ||
    !Array.isArray(points) ||
    points.length < 3 ||
    points.length > 32 ||
    typeof args.height_mm !== "number" ||
    !Number.isFinite(args.height_mm) ||
    args.height_mm < 1 ||
    args.height_mm > 1000 ||
    points.some(point =>
      !Array.isArray(point) ||
      point.length !== 2 ||
      point.some(value =>
        typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 500
      )
    )
  ) {
    throw new Error("The CAD tool supplied invalid profile data; use 3–32 finite points within ±500 mm and a height of 1–1000 mm.");
  }
  const signedArea = points.reduce((area, point, index) => {
    const next = points[(index + 1) % points.length];
    return area + point[0] * next[1] - next[0] * point[1];
  }, 0) / 2;
  if (Math.abs(signedArea) < 0.001) throw new Error("The CAD profile has no measurable enclosed area.");
  if (signedArea < 0) points.reverse();
  const cross = (a, b, c) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const onSegment = (a, b, point) =>
    Math.abs(cross(a, b, point)) < 1e-8 &&
    point[0] >= Math.min(a[0], b[0]) - 1e-8 &&
    point[0] <= Math.max(a[0], b[0]) + 1e-8 &&
    point[1] >= Math.min(a[1], b[1]) - 1e-8 &&
    point[1] <= Math.max(a[1], b[1]) + 1e-8;
  const intersects = (a, b, c, d) => {
    const abC = cross(a, b, c);
    const abD = cross(a, b, d);
    const cdA = cross(c, d, a);
    const cdB = cross(c, d, b);
    return (
      (abC * abD < 0 && cdA * cdB < 0) ||
      onSegment(a, b, c) ||
      onSegment(a, b, d) ||
      onSegment(c, d, a) ||
      onSegment(c, d, b)
    );
  };
  for (let first = 0; first < points.length; first++) {
    const firstNext = (first + 1) % points.length;
    if (
      Math.hypot(
        points[first][0] - points[firstNext][0],
        points[first][1] - points[firstNext][1]
      ) < 0.001
    ) {
      throw new Error("The CAD profile contains a zero-length edge.");
    }
    for (let second = first + 1; second < points.length; second++) {
      const secondNext = (second + 1) % points.length;
      if (first === second || firstNext === second || secondNext === first) continue;
      if (intersects(points[first], points[firstNext], points[second], points[secondNext])) {
        throw new Error("The CAD profile crosses itself; use a simple closed outline.");
      }
    }
  }
  const connection = session.onshape;
  if (!connection) throw new Error("Connect Onshape before creating model geometry.");
  const accessToken = await getOnshapeAccessToken(connection);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  const api = "https://cad.onshape.com/api";
  const documentResponse = await fetch(`${api}/documents`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Orbit - ${name}` }),
    signal: AbortSignal.timeout(20000)
  });
  const documentText = await documentResponse.text();
  assertOnshapeSuccess(documentResponse, "Onshape document creation", documentText);
  const document = JSON.parse(documentText);
  const documentId = document?.id;
  let workspaceId = document?.defaultWorkspace?.id;
  if (typeof documentId !== "string" || !documentId) {
    throw new Error("Onshape returned an invalid document response.");
  }
  if (!workspaceId) {
    const workspaceResponse = await fetch(
      `${api}/documents/${encodeURIComponent(documentId)}/workspaces`,
      { headers, signal: AbortSignal.timeout(15000) }
    );
    const workspaceText = await workspaceResponse.text();
    assertOnshapeSuccess(workspaceResponse, "Onshape workspace lookup", workspaceText);
    const workspaces = JSON.parse(workspaceText);
    workspaceId = Array.isArray(workspaces) ? workspaces[0]?.id : workspaces?.items?.[0]?.id;
  }
  if (typeof workspaceId !== "string" || !workspaceId) {
    throw new Error("Onshape returned a document without a workspace.");
  }
  const elementsResponse = await fetch(
    `${api}/documents/d/${encodeURIComponent(documentId)}/w/${encodeURIComponent(workspaceId)}/elements`,
    { headers, signal: AbortSignal.timeout(15000) }
  );
  const elementsText = await elementsResponse.text();
  assertOnshapeSuccess(elementsResponse, "Onshape Part Studio lookup", elementsText);
  const elements = JSON.parse(elementsText);
  const partStudio = Array.isArray(elements)
    ? elements.find(element =>
        element?.elementType === "PARTSTUDIO" && typeof element.id === "string"
      )
    : null;
  if (!partStudio) throw new Error("Onshape did not create a default Part Studio.");

  const edges = points.map((start, index) => {
    const end = points[(index + 1) % points.length];
    const startX = start[0] / 1000;
    const startY = start[1] / 1000;
    const dx = (end[0] - start[0]) / 1000;
    const dy = (end[1] - start[1]) / 1000;
    const length = Math.hypot(dx, dy);
    return {
      btType: "BTMSketchCurveSegment-155",
      entityId: `edge${index + 1}`,
      startPointId: `edge${index + 1}.start`,
      endPointId: `edge${index + 1}.end`,
      startParam: 0,
      endParam: length,
      geometry: {
        btType: "BTCurveGeometryLine-117",
        pntX: startX,
        pntY: startY,
        dirX: dx / length,
        dirY: dy / length
      },
      isConstruction: false
    };
  });
  const constraints = points.map((_, index) => ({
    btType: "BTMSketchConstraint-2",
    constraintType: "COINCIDENT",
    entityId: `join${index + 1}`,
    parameters: [
      {
        btType: "BTMParameterString-149",
        value: `edge${index + 1}.end`,
        parameterId: "localFirst"
      },
      {
        btType: "BTMParameterString-149",
        value: `edge${(index + 1) % points.length + 1}.start`,
        parameterId: "localSecond"
      }
    ]
  }));
  const featuresUrl =
    `${api}/partstudios/d/${encodeURIComponent(documentId)}/w/${encodeURIComponent(workspaceId)}` +
    `/e/${encodeURIComponent(partStudio.id)}/features`;
  const sketchResponse = await fetch(featuresUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      btType: "BTFeatureDefinitionCall-1406",
      feature: {
        btType: "BTMSketch-151",
        featureId: "orbit_profile_sketch",
        featureType: "newSketch",
        name: "Orbit Box Profile",
        suppressed: false,
        parameters: [{
          btType: "BTMParameterQueryList-148",
          queries: [{
            btType: "BTMIndividualQuery-138",
            queryString: 'query=qCreatedBy(makeId("Top"), EntityType.FACE);'
          }],
          parameterId: "sketchPlane"
        }],
        entities: edges,
        constraints
      }
    }),
    signal: AbortSignal.timeout(20000)
  });
  const sketchText = await sketchResponse.text();
  assertOnshapeSuccess(sketchResponse, "Onshape sketch creation", sketchText);
  const sketchResult = JSON.parse(sketchText);
  const sketchStatus = sketchResult?.featureState?.featureStatus;
  if (sketchStatus === "ERROR" || sketchStatus === "WARNING") {
    throw new Error(`Onshape reports the sketch as ${sketchStatus}; no solid was created.`);
  }
  const returnedSketchId = sketchResult?.feature?.featureId;
  const sketchFeatureId =
    typeof returnedSketchId === "string" && /^[A-Za-z0-9._-]+$/.test(returnedSketchId)
      ? returnedSketchId
      : "orbit_profile_sketch";

  const extrudeResponse = await fetch(featuresUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      btType: "BTFeatureDefinitionCall-1406",
      feature: {
        btType: "BTMFeature-134",
        featureId: "orbit_box_extrude",
        featureType: "extrude",
        name: "Orbit Profile Extrude",
        suppressed: false,
        namespace: "",
        parameters: [
          {
            btType: "BTMParameterQueryList-148",
            queries: [{
              btType: "BTMIndividualSketchRegionQuery-140",
              featureId: sketchFeatureId,
              filterInnerLoops: true,
              queryString: `query = qSketchRegion(id + "${sketchFeatureId}", true);`
            }],
            parameterId: "entities"
          },
          {
            btType: "BTMParameterEnum-145",
            enumName: "NewBodyOperationType",
            value: "NEW",
            parameterId: "operationType"
          },
          {
            btType: "BTMParameterQuantity-147",
            isInteger: false,
            expression: `${args.height_mm} mm`,
            parameterId: "depth"
          },
          { btType: "BTMParameterBoolean-144", value: false, parameterId: "oppositeDirection" }
        ]
      }
    }),
    signal: AbortSignal.timeout(20000)
  });
  const extrudeText = await extrudeResponse.text();
  assertOnshapeSuccess(extrudeResponse, "Onshape extrusion", extrudeText);
  const extrudeResult = JSON.parse(extrudeText);
  const extrudeStatus = extrudeResult?.featureState?.featureStatus;
  if (extrudeStatus === "ERROR" || extrudeStatus === "WARNING") {
    throw new Error(`Onshape reports the extrusion as ${extrudeStatus}; the model may be incomplete.`);
  }
  const url =
    `https://cad.onshape.com/documents/${encodeURIComponent(documentId)}` +
    `/w/${encodeURIComponent(workspaceId)}/e/${encodeURIComponent(partStudio.id)}`;
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  return {
    url,
    dimensions_mm: {
      profile_width: Math.max(...xs) - Math.min(...xs),
      profile_height: Math.max(...ys) - Math.min(...ys),
      extrusion: args.height_mm
    },
    profile_point_count: points.length,
    document_name: `Orbit - ${name}`
  };
}

function writeSseEvent(response, event, data) {
  if (event) response.write(`event: ${event}\n`);
  response.write(`data: ${JSON.stringify(data)}\n\n`);
}

function extractKiloReply(result) {
  const content = result.choices?.[0]?.message?.content;
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
        .filter(part => part && part.type === "text" && typeof part.text === "string")
        .map(part => part.text)
        .join("")
      : "";
}

async function pipeKiloStream(upstream, response, options = {}) {
  if (!response.headersSent) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.flushHeaders?.();
  }

  const reader = upstream.body?.getReader();
  if (!reader) {
    writeSseEvent(response, "error", {
      error: "Kilo returned an empty streaming response."
    });
    response.end();
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let reply = "";
  let closed = false;
  const onClose = () => {
    if (!response.writableEnded) {
      closed = true;
      void reader.cancel();
    }
  };
  response.once("close", onClose);

  const consumeEvent = eventText => {
    const data = eventText
      .split("\n")
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return;

    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      throw new Error("Kilo returned malformed streaming data.");
    }

    if (payload.error) {
      const detail =
        typeof payload.error === "string"
          ? payload.error
          : payload.error.message;
      throw new Error(
        typeof detail === "string" && detail.trim()
          ? detail.trim().slice(0, 240)
          : "Kilo returned a streaming error."
      );
    }

    const delta = payload.choices?.[0]?.delta?.content;
    if (typeof delta !== "string" || !delta) return;
    reply += delta;
    writeSseEvent(response, "delta", { delta });
  };

  try {
    while (!closed) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const eventText = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        consumeEvent(eventText);
        boundary = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeEvent(buffer);
    if (!closed) {
      if (!reply.trim()) {
        writeSseEvent(response, "error", {
          error: options.errorMessage || "Kilo returned no text. Try rephrasing your request."
        });
      } else {
        const completionSuffix =
          typeof options.completionSuffix === "string" &&
          !reply.includes(options.completionSuffix.url)
            ? options.completionSuffix.text
            : "";
        if (completionSuffix) {
          reply += completionSuffix;
          writeSseEvent(response, "delta", { delta: completionSuffix });
        }
        writeSseEvent(response, "done", { reply: reply.trim() });
      }
      response.end();
    }
  } catch (error) {
    console.error("Kilo streaming response failed:", error.message);
    if (!closed && !response.writableEnded) {
      writeSseEvent(response, "error", {
        error: options.errorMessage || "Kilo's response stream ended unexpectedly."
      });
      response.end();
    }
  } finally {
    response.off("close", onClose);
    reader.releaseLock();
  }
}

// ========================================
// AI CHAT HANDLER
// ========================================

async function handleChat(request, response, session) {
  try {
    const body = await readJson(request);

    const contents = validateMessages(body);

    const validModes = ["general", "coding", "ftc-java", "cad"];
    const mode = typeof body.mode === "string"
      ? body.mode
      : validModes.includes(body.model)
        ? body.model
        : "general";
    const modelId =
      typeof body.modelId === "string"
        ? body.modelId
        : KILO_MODEL;
    let maxTokens = KILO_DEFAULT_MAX_TOKENS;

    if (!/^[a-zA-Z0-9._:/-]+$/.test(modelId)) {
      throw Object.assign(
        new Error("Choose a valid Kilo model."),
        { status: 400 }
      );
    }

    if (modelId !== KILO_MODEL) {
      const availableModels = await getFreeKiloModels();
      const selectedModel = availableModels.find(
        model => model.id === modelId
      );
      if (!selectedModel) {
        throw Object.assign(
          new Error("Choose a free Kilo model from the model selector."),
          { status: 400 }
        );
      }
      maxTokens = selectedModel.maxTokens;
    }

    const recentContents =
      contents.slice(-(KILO_MAX_MESSAGES - 1));
    if (
      recentContents.length > 1 &&
      recentContents[0].role === "model"
    ) {
      recentContents.shift();
    }

    const messages = [
      {
        role: "system",
        content: systemPrompt(mode)
      },
      ...recentContents.map(message => ({
        role:
          message.role === "model"
            ? "assistant"
            : "user",
        content: message.image
          ? [
              { type: "text", text: message.text },
              {
                type: "image_url",
                image_url: { url: message.image }
              }
            ]
          : message.text
      }))
    ];

    const withOnshapeTool = mode === "cad" && Boolean(session.onshape);
    const upstream = await requestKilo(messages, modelId, maxTokens, {
      stream: !withOnshapeTool,
      ...(withOnshapeTool ? { tools: ONSHAPE_CAD_TOOLS } : {})
    });

    if (!upstream || !upstream.ok) {
      const status = upstream?.status === 429 ? 429 : 502;
      let error = status === 429
        ? "Kilo's free service is busy. Please wait a moment and try again."
        : `Kilo's free service could not complete the request (HTTP ${upstream?.status || "unknown"}).`;
      if (upstream && status !== 429) {
        const upstreamBody = await upstream.text();
        let detail = "";
        try {
          const errorData = JSON.parse(upstreamBody);
          detail =
            errorData?.error?.message ||
            errorData?.message ||
            "";
        } catch {
          detail = upstreamBody;
        }
        if (typeof detail === "string" && detail.trim()) {
          error += ` ${detail.trim().replace(/\s+/g, " ").slice(0, 240)}`;
        }
      }
      sendJson(response, status, { error });
      return;
    }

    if (withOnshapeTool) {
      const result = await upstream.json();
      const assistantMessage = result.choices?.[0]?.message;
      const toolCalls = assistantMessage?.tool_calls || [];
      if (toolCalls.length > 1) {
        throw new Error("The CAD request returned multiple model operations; only one model operation is supported per request.");
      }
      if (toolCalls.length === 1) {
        const toolCall = toolCalls[0];
        if (toolCall?.function?.name !== "onshape_create_extrusion") {
          throw new Error("The AI requested an unsupported Onshape operation.");
        }
        if (typeof toolCall.id !== "string" || !toolCall.id) {
          throw new Error("The AI returned an Onshape tool call without an identifier.");
        }
        let args;
        try {
          args = JSON.parse(toolCall.function.arguments);
        } catch {
          throw new Error("The AI returned invalid dimensions for the Onshape model.");
        }
        let model;
        try {
          model = await createOnshapeExtrusion(session, args);
        } catch (error) {
          throw Object.assign(
            new Error(`Could not create Onshape model: ${error.message}`),
            { status: 422 }
          );
        }
        messages.push(
          {
            role: "assistant",
            content: assistantMessage.content || null,
            tool_calls: [toolCall]
          },
          {
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ success: true, ...model })
          }
        );
        const followup = await requestKilo(messages, modelId, maxTokens);
        if (!followup.ok) {
          await followup.text();
          throw Object.assign(
            new Error(`Onshape geometry was created, but its final response failed. Open the model: ${model.url}`),
            { status: 422 }
          );
        }
        if (followup.headers.get("content-type")?.includes("text/event-stream")) {
          await pipeKiloStream(followup, response, {
            completionSuffix: {
              url: model.url,
              text: `\n\n[Open your editable Onshape model](${model.url})`
            },
            errorMessage: `The Onshape model was created, but the final AI stream failed. Open the model: ${model.url}`
          });
        } else {
          let finalResult;
          try {
            finalResult = await followup.json();
          } catch {
            throw Object.assign(
              new Error(`Onshape geometry was created. Open the model: ${model.url}`),
              { status: 422 }
            );
          }
          let reply = extractKiloReply(finalResult).trim();
          if (!reply) {
            throw Object.assign(
              new Error(`Onshape geometry was created. Open the model: ${model.url}`),
              { status: 422 }
            );
          }
          if (!reply.includes(model.url)) {
            reply += `\n\n[Open your editable Onshape model](${model.url})`;
          }
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no"
          });
          writeSseEvent(response, "delta", { delta: reply });
          writeSseEvent(response, "done", { reply });
          response.end();
        }
        return;
      }

      const reply = extractKiloReply(result).trim();
      if (!reply) throw new Error("Kilo returned no CAD response.");
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      writeSseEvent(response, "delta", { delta: reply });
      writeSseEvent(response, "done", { reply });
      response.end();
      return;
    }

    if (upstream.headers.get("content-type")?.includes("text/event-stream")) {
      await pipeKiloStream(upstream, response);
      return;
    }

    const result = await upstream.json();
    const reply = extractKiloReply(result).trim();
    if (!reply) {
      sendJson(response, 502, {
        error:
          "The AI provider returned no text. " +
          "Try rephrasing your request."
      });
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    writeSseEvent(response, "delta", { delta: reply });
    writeSseEvent(response, "done", { reply });
    response.end();

  } catch (error) {
    if (response.headersSent) return;

    const status = Number.isInteger(error.status)
      ? error.status
      : 502;

    if (status >= 500) {
      console.error(
        "Chat backend error:",
        error.message
      );
    }

    sendJson(response, status, {
      error:
        status < 500
          ? error.message
          : "The AI service is temporarily unavailable."
    });
  }
}

// ========================================
// HTTP SERVER
// ========================================

const server = http.createServer(
  async (request, response) => {
    setSecurityHeaders(response);

    const requestUrl = new URL(
      request.url,
      "http://localhost"
    );

    const pathname = requestUrl.pathname;

    // SUPABASE EMAIL AUTH

    if (
      pathname === "/auth/email/signup" ||
      pathname === "/auth/email/login"
    ) {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        sendJson(response, 405, {
          error: "Use POST for email authentication."
        });
        return;
      }

      await handleSupabaseEmailAuth(
        request,
        response,
        pathname.endsWith("/signup") ? "signup" : "login"
      );
      return;
    }

    // GOOGLE LOGIN

    if (
      pathname === "/auth/google" &&
      request.method === "GET"
    ) {
      await handleGoogleStart(response);
      return;
    }

    if (
      pathname === "/auth/google/callback" &&
      request.method === "GET"
    ) {
      await handleGoogleCallback(requestUrl, response);
      return;
    }

    // ONSHAPE LOGIN

    if (
      pathname === "/auth/onshape" &&
      request.method === "GET"
    ) {
      await handleOnshapeStart(request, response);
      return;
    }

    if (
      pathname === "/auth/onshape/callback" &&
      request.method === "GET"
    ) {
      await handleOnshapeCallback(requestUrl, response);
      return;
    }

    // SESSION CHECK

    if (pathname === "/api/session") {
      const session = getSession(request);

      if (!session) {
        sendJson(response, 401, {
          error: "Sign in required."
        });
        return;
      }

      sendJson(response, 200, {
        user: session.user,
        provider: session.provider
      });

      return;
    }

    // ONSHAPE CONNECTION AND DOCUMENTS

    if (pathname === "/api/onshape/status") {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendJson(response, 405, {
          error: "Use GET to check the Onshape connection."
        });
        return;
      }

      const session = getSession(request);
      if (!session) {
        sendJson(response, 401, { error: "Sign in required." });
        return;
      }

      sendJson(response, 200, {
        configured: Boolean(
          ONSHAPE.clientId && ONSHAPE.clientSecret
        ),
        callbackUrl: ONSHAPE_CALLBACK,
        connected: Boolean(
          session.onshape?.accessToken ||
          session.onshape?.refreshToken
        ),
        user: session.onshape?.user || null
      });
      return;
    }

    if (pathname === "/api/onshape/documents") {
      const session = getSession(request);
      if (!session) {
        sendJson(response, 401, { error: "Sign in required." });
        return;
      }

      await createOnshapeDocument(request, response, session);
      return;
    }

    // KILO FREE MODELS

    if (pathname === "/api/models") {
      if (!getSession(request)) {
        sendJson(response, 401, {
          error: "Sign in required."
        });
        return;
      }

      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendJson(response, 405, {
          error: "Use GET to load the free model list."
        });
        return;
      }

      try {
        const models = await getFreeKiloModels();
        sendJson(response, 200, {
          models,
          defaultModel: KILO_MODEL
        });
      } catch (error) {
        console.error(
          "Could not load Kilo's free model list:",
          error.message
        );
        sendJson(response, 502, {
          error: "Could not load Kilo's free model list."
        });
      }
      return;
    }

    // LOGOUT

    if (
      pathname === "/api/logout" &&
      request.method === "POST"
    ) {
      sessions.delete(
        cookieValue(request, "orbit_session")
      );

      response.writeHead(204, {
        "Set-Cookie": sessionCookie("", 0),
        "Cache-Control": "no-store"
      });

      response.end();
      return;
    }

    // AI CHAT

    if (pathname === "/api/chat") {
      if (!getSession(request)) {
        sendJson(response, 401, {
          error: "Sign in required."
        });
        return;
      }

      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");

        sendJson(response, 405, {
          error: "Use POST for chat requests."
        });
        return;
      }

      await handleChat(request, response, getSession(request));
      return;
    }

    // PROTECT MAIN PAGE

    if (
      (pathname === "/" ||
        pathname === "/index.html") &&
      !getSession(request)
    ) {
      redirect(response, "/login.html");
      return;
    }

    // STATIC FILE HANDLING

    const file = PUBLIC_FILES[pathname];

    if (
      !file ||
      !["GET", "HEAD"].includes(request.method)
    ) {
      response.writeHead(404, {
        "Content-Type":
          "text/plain; charset=utf-8"
      });
      response.end("Not found");
      return;
    }

    try {
      const content = await fs.promises.readFile(
        path.join(__dirname, file[0])
      );

      response.writeHead(200, {
        "Content-Type": file[1],
        "Cache-Control": "no-cache"
      });

      response.end(
        request.method === "HEAD"
          ? undefined
          : content
      );

    } catch {
      response.writeHead(404, {
        "Content-Type":
          "text/plain; charset=utf-8"
      });
      response.end("Not found");
    }
  }
);

// ========================================
// CLOUDFLARE QUICK TUNNEL
// ========================================

let quickTunnel = null;
let cloudflaredRetryTimer = null;
let cloudflaredRetryAttempt = 0;
let shuttingDown = false;

function scheduleCloudflareRetry(reason) {
  if (!CLOUDFLARED_ENABLED || shuttingDown || cloudflaredRetryTimer) return;

  const delay = Math.min(5 * 60_000, 5_000 * (2 ** cloudflaredRetryAttempt));
  cloudflaredRetryAttempt = Math.min(cloudflaredRetryAttempt + 1, 6);
  console.warn(
    `Cloudflare Quick Tunnel will retry in ${Math.round(delay / 1000)} seconds (${reason}).`
  );
  cloudflaredRetryTimer = setTimeout(() => {
    cloudflaredRetryTimer = null;
    void startCloudflareQuickTunnel();
  }, delay);
  cloudflaredRetryTimer.unref();
}

async function startCloudflareQuickTunnel() {
  if (!CLOUDFLARED_ENABLED || shuttingDown || quickTunnel) return;

  try {
    await installCloudflared(cloudflaredBin, {
      minimumVersion: CLOUDFLARED_MIN_VERSION
    });

    const tunnel = Tunnel.quick(
      `http://127.0.0.1:${PORT}`,
      { "--no-autoupdate": true }
    );
    quickTunnel = tunnel;

    tunnel.on("url", url => {
      if (!/^https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com\/?$/i.test(url)) {
        return;
      }
      console.log(`Cloudflare Quick Tunnel URL: ${url}`);
    });

    tunnel.on("connected", connection => {
      cloudflaredRetryAttempt = 0;
      console.log(
        `Cloudflare Quick Tunnel connected (${connection.location})`
      );
    });

    tunnel.on("error", error => {
      console.error(
        "Cloudflare Quick Tunnel error:",
        error.message
      );
      if (quickTunnel === tunnel) quickTunnel = null;
      try {
        tunnel.stop();
      } catch (stopError) {
        console.error("Could not stop failed Cloudflare Quick Tunnel:", stopError.message);
      }
      scheduleCloudflareRetry("tunnel error");
    });

    tunnel.on("exit", (code, signal) => {
      if (quickTunnel === tunnel) quickTunnel = null;
      console.warn(
        `Cloudflare Quick Tunnel exited (code ${code ?? "none"}, signal ${signal || "none"}).`
      );
      scheduleCloudflareRetry("tunnel process exited");
    });
  } catch (error) {
    console.error(
      "Could not start Cloudflare Quick Tunnel:",
      error.message
    );
    scheduleCloudflareRetry("tunnel startup failed");
  }
}

function shutdown(signal) {
  shuttingDown = true;
  console.log(`Received ${signal}; stopping Orbit and its Cloudflare tunnel.`);
  if (cloudflaredRetryTimer) clearTimeout(cloudflaredRetryTimer);
  if (quickTunnel) quickTunnel.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

// ========================================
// START SERVER
// ========================================

server.listen(PORT, () => {
  console.log(
    `Orbit AI backend listening on port ${PORT}`
  );

  console.log(
    "Kilo keyless inference enabled"
  );

  console.log(
    "Authentication providers: Google, Onshape"
  );

  console.log(
    `AI model: ${KILO_MODEL}`
  );

  if (CLOUDFLARED_ENABLED) {
    void startCloudflareQuickTunnel();
  } else {
    console.log(
      "Cloudflare Quick Tunnel disabled by CLOUDFLARED_ENABLED."
    );
  }
});
