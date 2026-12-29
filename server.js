"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

// =====================================
// CONFIGURATION
// =====================================

const PORT = Number(process.env.PORT) || 3000;

const API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.OPENROUTER_MODEL || "openrouter/free";

const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  "https://ifhlaihydvgecvmnesqi.supabase.co"
).replace(/\/+$/, "");

const SUPABASE_PUBLISHABLE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY;

const PUBLIC_ORIGIN = (
  process.env.PUBLIC_ORIGIN ||
  "https://orbit-7fyk.onrender.com"
).replace(/\/+$/, "");

const secureCookies = PUBLIC_ORIGIN.startsWith("https://");

// =====================================
// GOOGLE OAUTH CONFIGURATION
// =====================================

const GOOGLE = {
  clientId: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,

  authorizationEndpoint:
    "https://accounts.google.com/o/oauth2/v2/auth",

  tokenEndpoint:
    "https://oauth2.googleapis.com/token",

  userInfoEndpoint:
    "https://openidconnect.googleapis.com/v1/userinfo"
};

// =====================================
// STORAGE
// =====================================

const oauthStates = new Map();
const sessions = new Map();
const requestCounts = new Map();

const SESSION_MAX_AGE_MS =
  7 * 24 * 60 * 60 * 1000;

const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 15;

const MAX_BODY_BYTES = 100_000;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_TOTAL_CHARS = 80_000;

// =====================================
// PUBLIC FILES
// =====================================

const PUBLIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],

  "/index.html": [
    "index.html",
    "text/html; charset=utf-8"
  ],

  "/login.html": [
    "login.html",
    "text/html; charset=utf-8"
  ],

  "/styles.css": [
    "styles.css",
    "text/css; charset=utf-8"
  ],

  "/script.js": [
    "script.js",
    "text/javascript; charset=utf-8"
  ],

  "/login.js": [
    "login.js",
    "text/javascript; charset=utf-8"
  ]
};

// =====================================
// VALIDATE AI MODEL
// =====================================

if (!/^[a-zA-Z0-9._:/-]+$/.test(MODEL)) {
  throw new Error(
    "OPENROUTER_MODEL contains invalid characters."
  );
}

// =====================================
// REDIRECT HELPER
// =====================================

function redirect(response, location, cookies) {
  const headers = {
    Location: location,
    "Cache-Control": "no-store"
  };

  if (cookies) {
    headers["Set-Cookie"] = cookies;
  }

  response.writeHead(302, headers);
  response.end();
}

// =====================================
// COOKIE HELPERS
// =====================================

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

function sessionCookie(token, maxAge) {
  return (
    `orbit_session=${encodeURIComponent(token)}; ` +
    `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}` +
    (secureCookies ? "; Secure" : "")
  );
}

function stateCookie(state, maxAge) {
  return (
    `orbit_oauth_state=${encodeURIComponent(state)}; ` +
    `HttpOnly; SameSite=Lax; Path=/auth/google; ` +
    `Max-Age=${maxAge}` +
    (secureCookies ? "; Secure" : "")
  );
}

// =====================================
// USER SESSIONS
// =====================================

function getSession(request) {
  const token = cookieValue(
    request,
    "orbit_session"
  );

  const session = sessions.get(token);

  if (!session) {
    return null;
  }

  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }

  return session;
}

function createSession(
  response,
  provider,
  user,
  extraCookie
) {
  const token = crypto
    .randomBytes(32)
    .toString("hex");

  sessions.set(token, {
    provider,
    user,
    expiresAt:
      Date.now() + SESSION_MAX_AGE_MS
  });

  const cookies = [
    sessionCookie(
      token,
      SESSION_MAX_AGE_MS / 1000
    )
  ];

  if (extraCookie) {
    cookies.push(extraCookie);
  }

  redirect(response, "/", cookies);
}

// =====================================
// SECURITY HEADERS
// =====================================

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

// =====================================
// JSON RESPONSE
// =====================================

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type":
      "application/json; charset=utf-8",

    "Cache-Control": "no-store"
  });

  response.end(JSON.stringify(data));
}

// =====================================
// RATE LIMITING
// =====================================

function checkRateLimit(request) {
  const now = Date.now();

  const ip =
    request.socket.remoteAddress ||
    "unknown";

  const entry = requestCounts.get(ip);

  if (
    !entry ||
    now - entry.startedAt >= RATE_WINDOW_MS
  ) {
    requestCounts.set(ip, {
      startedAt: now,
      count: 1
    });

    return true;
  }

  entry.count += 1;

  return entry.count <= RATE_LIMIT;
}

// =====================================
// READ JSON REQUEST
// =====================================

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

// =====================================
// GOOGLE LOGIN START
// =====================================

function handleOAuthStart(request, response) {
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

  if (!checkRateLimit(request)) {
    sendJson(response, 429, {
      error: "Too many login attempts."
    });

    return;
  }

  const state = crypto
    .randomBytes(32)
    .toString("hex");

  oauthStates.set(state, {
    expiresAt:
      Date.now() + 10 * 60 * 1000
  });

  const url = new URL(
    GOOGLE.authorizationEndpoint
  );

  url.search = new URLSearchParams({
    client_id: GOOGLE.clientId,

    redirect_uri:
      `${PUBLIC_ORIGIN}/auth/google/callback`,

    response_type: "code",

    scope: "openid email profile",

    state
  }).toString();

  redirect(
    response,
    url.toString(),
    stateCookie(state, 600)
  );
}

// =====================================
// GOOGLE LOGIN CALLBACK
// =====================================

async function handleOAuthCallback(
  request,
  requestUrl,
  response
) {
  const state =
    requestUrl.searchParams.get("state") || "";

  const cookieState = cookieValue(
    request,
    "orbit_oauth_state"
  );

  const savedState = oauthStates.get(state);

  oauthStates.delete(state);

  const clearState = stateCookie("", 0);

  if (
    !state ||
    !cookieState ||
    state !== cookieState ||
    !savedState ||
    savedState.expiresAt <= Date.now()
  ) {
    redirect(
      response,
      "/login.html?error=session_expired",
      clearState
    );

    return;
  }

  if (requestUrl.searchParams.has("error")) {
    redirect(
      response,
      "/login.html?error=oauth_denied",
      clearState
    );

    return;
  }

  const code =
    requestUrl.searchParams.get("code");

  if (
    !code ||
    !GOOGLE.clientId ||
    !GOOGLE.clientSecret
  ) {
    redirect(
      response,
      "/login.html?error=oauth_failed",
      clearState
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

          client_secret:
            GOOGLE.clientSecret,

          code,

          grant_type:
            "authorization_code",

          redirect_uri:
            `${PUBLIC_ORIGIN}/auth/google/callback`
        }),

        signal:
          AbortSignal.timeout(15_000)
      }
    );

    const tokenData =
      await tokenResponse.json();

    if (
      !tokenResponse.ok ||
      typeof tokenData.access_token !== "string"
    ) {
      throw new Error(
        "Token exchange failed"
      );
    }

    const profileResponse = await fetch(
      GOOGLE.userInfoEndpoint,
      {
        headers: {
          Authorization:
            `Bearer ${tokenData.access_token}`
        },

        signal:
          AbortSignal.timeout(15_000)
      }
    );

    const profile =
      await profileResponse.json();

    if (
      !profileResponse.ok ||
      typeof profile.sub !== "string" ||
      typeof profile.email !== "string" ||
      profile.email_verified !== true
    ) {
      throw new Error(
        "Google did not return a verified profile"
      );
    }

    createSession(
      response,
      "google",
      {
        id: profile.sub,
        email: profile.email,
        name:
          profile.name || profile.email
      },
      clearState
    );

  } catch (error) {
    console.error(
      "Google sign-in failed:",
      error.message
    );

    redirect(
      response,
      "/login.html?error=oauth_failed",
      clearState
    );
  }
}

// =====================================
// SUPABASE EMAIL CALLBACK
// =====================================

async function handleSupabaseEmailCallback(
  requestUrl,
  response
) {
  const tokenHash =
    requestUrl.searchParams.get("token_hash");

  const type =
    requestUrl.searchParams.get("type");

  if (
    !SUPABASE_URL ||
    !SUPABASE_PUBLISHABLE_KEY ||
    !tokenHash ||
    !["magiclink", "signup"].includes(type)
  ) {
    redirect(
      response,
      "/login.html?error=email_failed"
    );

    return;
  }

  try {
    const verification = await fetch(
      `${SUPABASE_URL}/auth/v1/verify`,
      {
        method: "POST",

        headers: {
          "Content-Type":
            "application/json",

          apikey:
            SUPABASE_PUBLISHABLE_KEY
        },
