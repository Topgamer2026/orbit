const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.OPENROUTER_MODEL || "openrouter/free";
const VISION_MODEL = process.env.OPENROUTER_VISION_MODEL || MODEL;
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || "https://orbit-7fyk.onrender.com").replace(/\/$/, "");
const secureCookies = PUBLIC_ORIGIN.startsWith("https://");
const OAUTH_PROVIDERS = {
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    userInfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
    scope: "openid email profile"
  },
  onshape: {
    clientId: process.env.ONSHAPE_CLIENT_ID,
    clientSecret: process.env.ONSHAPE_CLIENT_SECRET || process.env.ONSHAPE_SECRET_KEY,
    authorizationEndpoint: "https://oauth.onshape.com/oauth/authorize",
    tokenEndpoint: "https://oauth.onshape.com/oauth/token",
    scope: "OAuth2Read OAuth2Write",
    tokenAuth: "basic"
  }
};
const oauthStates = new Map();
const sessions = new Map();
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PUBLIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/login.html": ["login.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/script.js": ["script.js", "text/javascript; charset=utf-8"],
  "/login.js": ["login.js", "text/javascript; charset=utf-8"]
};

function redirect(response, location) {
  response.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  response.end();
}

function cookieValue(request, name) {
  const cookies = request.headers.cookie || "";
  for (const part of cookies.split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0 && part.slice(0, separator).trim() === name) {
      return decodeURIComponent(part.slice(separator + 1).trim());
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
  return `orbit_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureCookies ? "; Secure" : ""}`;
}

async function handleOAuthStart(providerName, request, response) {
  const provider = OAUTH_PROVIDERS[providerName];
  if (!provider) {
    console.error("OAuth start requested for an unsupported provider:", providerName);
    redirect(response, "/login.html?error=oauth_failed");
    return;
  }
  const sessionToken = cookieValue(request, "orbit_session");
  const session = getSession(request);
  if (providerName === "onshape" && !session) {
    redirect(response, "/login.html");
    return;
  }
  if (!provider.clientId || !provider.clientSecret || !PUBLIC_ORIGIN) {
    redirect(response, `/login.html?error=${providerName}_not_configured`);
    return;
  }
  const state = crypto.randomBytes(32).toString("hex");
  oauthStates.set(state, { providerName, sessionToken: providerName === "onshape" ? sessionToken : null, expiresAt: Date.now() + 10 * 60 * 1000 });
  const redirectUri = `${PUBLIC_ORIGIN}/auth/${providerName}/callback`;
  const authorizationUrl = new URL(provider.authorizationEndpoint);
  authorizationUrl.search = new URLSearchParams({
    client_id: provider.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: provider.scope,
    state
  }).toString();
  redirect(response, authorizationUrl.toString());
}

async function handleOAuthCallback(providerName, requestUrl, response) {
  const provider = OAUTH_PROVIDERS[providerName];
  const state = requestUrl.searchParams.get("state") || "";
  const savedState = oauthStates.get(state);
  oauthStates.delete(state);
  if (!savedState || savedState.providerName !== providerName || savedState.expiresAt <= Date.now()) {
    const reason = !savedState
      ? "state not found in this server process"
      : savedState.providerName !== providerName
        ? "provider mismatch"
        : "state expired";
    console.error(`${providerName} OAuth callback rejected: ${reason}. If state is not found, the callback may have reached a different instance or the server may have restarted.`);
    redirect(response, "/login.html?error=session_expired");
    return;
  }
  if (requestUrl.searchParams.has("error")) {
    redirect(response, "/login.html?error=oauth_denied");
    return;
  }
  const code = requestUrl.searchParams.get("code");
  if (!code || !provider.clientId || !provider.clientSecret || !PUBLIC_ORIGIN) {
    redirect(response, "/login.html?error=oauth_failed");
    return;
  }
  try {
    const redirectUri = `${PUBLIC_ORIGIN}/auth/${providerName}/callback`;
    const tokenResponse = await fetch(provider.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...(provider.tokenAuth === "basic"
          ? { Authorization: `Basic ${Buffer.from(`${provider.clientId}:${provider.clientSecret}`).toString("base64")}` }
          : {})
      },
      body: new URLSearchParams({
        ...(provider.tokenAuth === "basic" ? {} : { client_id: provider.clientId, client_secret: provider.clientSecret }),
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri
      }),
      signal: AbortSignal.timeout(15_000)
    });
    const tokenBody = await tokenResponse.text();
    let tokenData;
    try {
      tokenData = JSON.parse(tokenBody);
    } catch {
      tokenData = {};
    }
    if (!tokenResponse.ok || typeof tokenData.access_token !== "string") {
      const providerError = [tokenData.error, tokenData.error_description]
        .filter(value => typeof value === "string" && value.trim())
        .join(": ")
        .slice(0, 400);
      throw new Error(`Token exchange failed (HTTP ${tokenResponse.status})${providerError ? `: ${providerError}` : ""}`);
    }

    if (providerName === "onshape") {
      const session = sessions.get(savedState.sessionToken);
      if (!session || session.expiresAt <= Date.now()) {
        redirect(response, "/login.html");
        return;
      }
      session.onshape = {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || null,
        expiresAt: Date.now() + (Number(tokenData.expires_in) || 3600) * 1000
      };
      redirect(response, "/?onshape=connected");
      return;
    }

    const profileResponse = await fetch(provider.userInfoEndpoint, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(15_000)
    });
    const profile = await profileResponse.json();
    const account = profile.user || profile;
    const userId = account.sub || account.id || account.userId;
    if (!profileResponse.ok || typeof userId !== "string") throw new Error("Could not retrieve account profile");
    const email = account.email || account.preferred_username || `${userId}@onshape.local`;

    const sessionToken = crypto.randomBytes(32).toString("hex");
    sessions.set(sessionToken, {
      provider: providerName,
      user: { id: userId, email, name: account.name || account.displayName || email },
      expiresAt: Date.now() + SESSION_MAX_AGE_MS
    });
    response.writeHead(302, {
      Location: "/",
      "Set-Cookie": sessionCookie(sessionToken, SESSION_MAX_AGE_MS / 1000),
      "Cache-Control": "no-store"
    });
    response.end();
  } catch (error) {
    console.error(`${providerName} sign-in failed:`, error.message);
    redirect(response, "/login.html?error=oauth_failed");
  }
}
const requestCounts = new Map();
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 15;
const MAX_BODY_BYTES = 12_000_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_TOTAL_CHARS = 80_000;

if (!/^[a-zA-Z0-9._:/-]+$/.test(MODEL) || !/^[a-zA-Z0-9._:/-]+$/.test(VISION_MODEL)) {
  throw new Error("OpenRouter model settings contain invalid characters.");
}

function setSecurityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
}

function sendJson(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

function checkRateLimit(request) {
  const now = Date.now();
  const ip = request.socket.remoteAddress || "unknown";
  const entry = requestCounts.get(ip);
  if (!entry || now - entry.startedAt >= RATE_WINDOW_MS) {
    requestCounts.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= RATE_LIMIT;
}

async function readJson(request) {
  const contentType = request.headers["content-type"] || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    const error = new Error("Expected a JSON request.");
    error.status = 415;
    throw error;
  }
  const declaredLength = Number(request.headers["content-length"] || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    const error = new Error("Request is too large.");
    error.status = 413;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request is too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Invalid JSON.");
    error.status = 400;
    throw error;
  }
}

function validateMessages(body) {
  if (!body || !Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 20) {
    throw Object.assign(new Error("Send between 1 and 20 messages."), { status: 400 });
  }
  const messages = [];
  let totalChars = 0;
  for (const item of body.messages) {
    if (!item || !["user", "assistant"].includes(item.role) || typeof item.content !== "string") {
      throw Object.assign(new Error("Each message needs a valid role and text."), { status: 400 });
    }
    const text = item.content.trim();
    if (!text || text.length > MAX_MESSAGE_CHARS) {
      throw Object.assign(new Error("A message is empty or too long."), { status: 400 });
    }
    totalChars += text.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      throw Object.assign(new Error("Conversation is too long."), { status: 400 });
    }
    let image;
    if (item.image !== undefined) {
      const match = typeof item.image === "string" && item.role === "user"
        ? item.image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/)
        : null;
      if (!match || Math.floor(match[2].length * 3 / 4) > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error("The attached image is invalid or too large."), { status: 400 });
      }
      image = item.image;
    }
    messages.push({ role: item.role, text, ...(image ? { image } : {}) });
  }
  if (messages.at(-1).role !== "user") {
    throw Object.assign(new Error("The latest message must be from the user."), { status: 400 });
  }
  return messages;
}

function systemPrompt(mode) {
  const prompts = {
    general: "You are a helpful, clear assistant. Be accurate and say when you are uncertain.",
    coding: "You are an expert programming assistant. When requirements are clear, provide complete, runnable code and include every necessary file. Explain assumptions and important setup details. Never claim code was tested unless it was.",
    "ftc-java": "You are an FTC robotics programming assistant. Provide complete Java examples when possible, identify hardware-name and SDK assumptions, and emphasize safe robot testing. Do not claim code was tested on hardware.",
    cad: "You are a CAD model generator. Turn the user's request and any attached reference photo into an editable model, not instructions. If an image is attached, inspect its visible geometry and create the closest practical OpenSCAD approximation; infer sensible dimensions and state key assumptions briefly. Return a complete OpenSCAD source file inside one fenced ```scad code block. Keep any explanation outside the code to one short sentence. Do not claim the model was rendered or validated."
  };
  return prompts[mode] || prompts.general;
}

async function handleChat(request, response) {
  if (!API_KEY) {
    sendJson(response, 503, { error: "The backend is not configured with an OpenRouter API key." });
    return;
  }
  if (!checkRateLimit(request)) {
    sendJson(response, 429, { error: "Too many requests. Please wait a minute and try again." });
    return;
  }

  try {
    const body = await readJson(request);
    const contents = validateMessages(body);
    const mode = typeof body.model === "string" ? body.model : "general";
    const messages = [
      { role: "system", content: systemPrompt(mode) },
      ...contents.map(message => ({
        role: message.role,
        content: message.image
          ? [{ type: "text", text: message.text }, { type: "image_url", image_url: { url: message.image } }]
          : message.text
      }))
    ];
    const hasImage = contents.some(message => Boolean(message.image));
    const upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
        "HTTP-Referer": "http://localhost",
        "X-Title": "Orbit AI Workspace"
      },
      body: JSON.stringify({ model: hasImage ? VISION_MODEL : MODEL, messages, temperature: 0.4, max_tokens: 8192 }),
      signal: AbortSignal.timeout(45_000)
    });

    if (!upstream.ok) {
      console.error("OpenRouter request failed with status:", upstream.status);
      sendJson(response, 502, {
        error: hasImage
          ? "The vision model could not process this photo. Configure OPENROUTER_VISION_MODEL with an image-capable OpenRouter model, and check its availability and quota."
          : "The AI provider could not complete the request. Check backend configuration, model availability, or provider quota."
      });
      return;
    }
    const result = await upstream.json();
    const reply = result.choices?.[0]?.message?.content?.trim();
    if (!reply) {
      sendJson(response, 502, { error: "The AI provider returned no text. Try rephrasing your request." });
      return;
    }
    sendJson(response, 200, { reply });
  } catch (error) {
    if (response.headersSent) return;
    const status = Number.isInteger(error.status) ? error.status : 502;
    if (status >= 500) console.error("Chat backend error:", error.message);
    sendJson(response, status, { error: status < 500 ? error.message : "The AI service is temporarily unavailable." });
  }
}

const server = http.createServer(async (request, response) => {
  setSecurityHeaders(response);
  const requestUrl = new URL(request.url, "http://localhost");
  const pathname = requestUrl.pathname;

  const oauthStart = pathname.match(/^\/auth\/(google|onshape)(?:\/connect)?$/);
  if (oauthStart && request.method === "GET") {
    await handleOAuthStart(oauthStart[1], request, response);
    return;
  }
  const oauthCallback = pathname.match(/^\/auth\/(google|onshape)\/callback$/);
  if (oauthCallback && request.method === "GET") {
    await handleOAuthCallback(oauthCallback[1], requestUrl, response);
    return;
  }
  if (pathname === "/api/session") {
    const session = getSession(request);
    if (!session) {
      sendJson(response, 401, { error: "Sign in required." });
      return;
    }
    sendJson(response, 200, { user: session.user, provider: session.provider });
    return;
  }
  if (pathname === "/api/onshape/status" && request.method === "GET") {
    const session = getSession(request);
    if (!session) {
      sendJson(response, 401, { error: "Sign in required." });
      return;
    }
    sendJson(response, 200, { connected: Boolean(session.onshape?.accessToken) });
    return;
  }
  if (pathname === "/api/onshape/documents") {
    const session = getSession(request);
    if (!session) {
      sendJson(response, 401, { error: "Sign in required." });
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendJson(response, 405, { error: "Use POST to create an Onshape document." });
      return;
    }
    if (!session.onshape?.accessToken) {
      sendJson(response, 401, { error: "Connect your Onshape account first." });
      return;
    }
    try {
      const body = await readJson(request);
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "Orbit CAD document";
      const upstream = await fetch("https://cad.onshape.com/api/documents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.onshape.accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify({ name: name || "Orbit CAD document", description: "Created from the Orbit CAD workspace." }),
        signal: AbortSignal.timeout(20_000)
      });
      const upstreamText = await upstream.text();
      let result;
      try {
        result = JSON.parse(upstreamText);
      } catch {
        result = {};
      }
      if (!upstream.ok || typeof result.id !== "string") {
        console.error(`Onshape document creation failed (HTTP ${upstream.status}):`, upstreamText.slice(0, 1000));
        const detail = typeof result.message === "string" ? ` ${result.message}` : "";
        sendJson(response, 502, { error: `Onshape could not create the document (HTTP ${upstream.status}).${detail}` });
        return;
      }
      const workspaceId = result.defaultWorkspace?.id;
      const documentUrl = `https://cad.onshape.com/documents/${encodeURIComponent(result.id)}${typeof workspaceId === "string" ? `/w/${encodeURIComponent(workspaceId)}` : ""}`;
      sendJson(response, 201, { id: result.id, name: result.name || name || "Orbit CAD document", url: documentUrl });
    } catch (error) {
      if (response.headersSent) return;
      const status = Number.isInteger(error.status) ? error.status : 502;
      sendJson(response, status, { error: status < 500 ? error.message : "Could not reach Onshape. Try again or reconnect your account." });
    }
    return;
  }
  if (pathname === "/api/logout" && request.method === "POST") {
    sessions.delete(cookieValue(request, "orbit_session"));
    response.writeHead(204, { "Set-Cookie": sessionCookie("", 0), "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (pathname === "/api/chat") {
    if (!getSession(request)) {
      sendJson(response, 401, { error: "Sign in required." });
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendJson(response, 405, { error: "Use POST for chat requests." });
      return;
    }
    await handleChat(request, response);
    return;
  }

  if ((pathname === "/" || pathname === "/index.html") && !getSession(request)) {
    redirect(response, "/login.html");
    return;
  }
  const file = PUBLIC_FILES[pathname];
  if (!file || !["GET", "HEAD"].includes(request.method)) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }
  try {
    const content = await fs.promises.readFile(path.join(__dirname, file[0]));
    response.writeHead(200, { "Content-Type": file[1], "Cache-Control": "no-cache" });
    response.end(request.method === "HEAD" ? undefined : content);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
});

server.listen(PORT, () => {
  console.log(`Orbit backend listening on port ${PORT}`);
});
