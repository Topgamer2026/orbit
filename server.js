const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.OPENROUTER_MODEL || "openrouter/free";
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\\/$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || "").replace(/\\/$/, "");
const secureCookies = PUBLIC_ORIGIN.startsWith("https://");
const OAUTH_PROVIDERS = {
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    userInfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
    scope: "openid email profile"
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

async function handleOAuthStart(providerName, response) {
  const provider = OAUTH_PROVIDERS[providerName];
  if (!provider.clientId || !provider.clientSecret || !PUBLIC_ORIGIN) {
    redirect(response, `/login.html?error=${providerName}_not_configured`);
    return;
  }
  const state = crypto.randomBytes(32).toString("hex");
  oauthStates.set(state, { providerName, expiresAt: Date.now() + 10 * 60 * 1000 });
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

async function handleSupabaseEmailCallback(requestUrl, response) {
  const tokenHash = requestUrl.searchParams.get("token_hash");
  const type = requestUrl.searchParams.get("type");
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !tokenHash || !["magiclink", "signup"].includes(type)) {
    redirect(response, "/login.html?error=email_failed");
    return;
  }

  try {
    const verification = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY },
      body: JSON.stringify({ token_hash: tokenHash, type }),
      signal: AbortSignal.timeout(15_000)
    });
    const result = await verification.json();
    if (!verification.ok || !result.user?.id || !result.user?.email) throw new Error("Email link verification failed");

    const sessionToken = crypto.randomBytes(32).toString("hex");
    sessions.set(sessionToken, {
      provider: "email",
      user: { id: result.user.id, email: result.user.email, name: result.user.user_metadata?.full_name || result.user.email },
      expiresAt: Date.now() + SESSION_MAX_AGE_MS
    });
    response.writeHead(302, {
      Location: "/",
      "Set-Cookie": sessionCookie(sessionToken, SESSION_MAX_AGE_MS / 1000),
      "Cache-Control": "no-store"
    });
    response.end();
  } catch (error) {
    console.error("Supabase email sign-in failed:", error.message);
    redirect(response, "/login.html?error=email_failed");
  }
}

async function handleEmailSignIn(request, response) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !PUBLIC_ORIGIN) {
    sendJson(response, 503, { error: "Email sign-in is not configured yet." });
    return;
  }
  if (!checkRateLimit(request)) {
    sendJson(response, 429, { error: "Too many sign-in attempts. Please wait a minute and try again." });
    return;
  }

  try {
    const body = await readJson(request);
    const email = typeof body.email === "string" ? body.email.trim() : "";
    if (email.length > 254 || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
      sendJson(response, 400, { error: "Enter a valid email address." });
      return;
    }
    const result = await fetch(`${SUPABASE_URL}/auth/v1/otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY },
      body: JSON.stringify({ email, create_user: true, options: { emailRedirectTo: `${PUBLIC_ORIGIN}/auth/email/callback` } }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!result.ok) {
      console.error("Supabase could not send an email sign-in link:", result.status);
      sendJson(response, 502, { error: "Could not send a sign-in link. Check Supabase email authentication settings and try again." });
      return;
    }
    sendJson(response, 200, { sent: true });
  } catch (error) {
    console.error("Email sign-in request failed:", error.message);
    sendJson(response, 502, { error: "Could not send a sign-in link. Please try again later." });
  }
}

async function handleOAuthCallback(providerName, requestUrl, response) {
  const provider = OAUTH_PROVIDERS[providerName];
  const state = requestUrl.searchParams.get("state") || "";
  const savedState = oauthStates.get(state);
  oauthStates.delete(state);
  if (!savedState || savedState.providerName !== providerName || savedState.expiresAt <= Date.now()) {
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
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: provider.clientId,
        client_secret: provider.clientSecret,
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri
      }),
      signal: AbortSignal.timeout(15_000)
    });
    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || typeof tokenData.access_token !== "string") throw new Error("Token exchange failed");

    const profileResponse = await fetch(provider.userInfoEndpoint, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(15_000)
    });
    const profile = await profileResponse.json();
    if (!profileResponse.ok || typeof profile.sub !== "string") throw new Error("Could not retrieve account profile");
    const email = profile.email || profile.preferred_username;
    if (typeof email !== "string" || !email) throw new Error("Provider did not return an email address");

    const sessionToken = crypto.randomBytes(32).toString("hex");
    sessions.set(sessionToken, {
      provider: providerName,
      user: { id: profile.sub, email, name: profile.name || email },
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
const MAX_BODY_BYTES = 100_000;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_TOTAL_CHARS = 80_000;

if (!/^[a-zA-Z0-9._:/-]+$/.test(MODEL)) {
  throw new Error("OPENROUTER_MODEL contains invalid characters.");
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
    messages.push({ role: item.role === "assistant" ? "model" : "user", parts: [{ text }] });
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
    cad: "You are a CAD model generator. Turn the user's request into the actual model, not instructions for how they could make it. Return a complete, editable OpenSCAD source file inside one fenced ```scad code block. Choose sensible dimensions and details when unspecified. Keep any explanation outside the code to one short sentence. Do not claim the model was rendered or validated."
  };
  return prompts[mode] || prompts.general;
}

async function handleOnshapeDocuments(request, response) {
  const accessKey = process.env.ONSHAPE_ACCESS_KEY;
  const secretKey = process.env.ONSHAPE_SECRET_KEY;
  if (!accessKey || !secretKey) {
    sendJson(response, 503, { error: "Onshape is not configured. Add ONSHAPE_ACCESS_KEY and ONSHAPE_SECRET_KEY to the server environment." });
    return;
  }
  if (!checkRateLimit(request)) {
    sendJson(response, 429, { error: "Too many requests. Please wait a minute and try again." });
    return;
  }

  const method = "GET";
  const path = "/api/documents";
  const query = "";
  const contentType = "application/json";
  const accept = "application/json";
  const nonce = crypto.randomBytes(16).toString("hex");
  const date = new Date().toUTCString();
  const signingString = `${method}\n${nonce}\n${date}\n${contentType}\n${accept}\n${path}\n${query}\n`;
  const signature = crypto.createHmac("sha256", secretKey).update(signingString).digest("base64");

  try {
    const upstream = await fetch(`https://cad.onshape.com${path}`, {
      method,
      headers: {
        Accept: accept,
        "On-Nonce": nonce,
        "On-Date": date,
        "On-Content-Type": contentType,
        Authorization: `On ${accessKey}:HmacSHA256:${signature}`
      },
      signal: AbortSignal.timeout(20_000),
      cache: "no-store"
    });
    if (!upstream.ok) {
      console.error("Onshape API request failed with status:", upstream.status);
      sendJson(response, 502, { error: "Onshape could not return your documents. Check the API key permissions and try again." });
      return;
    }
    const result = await upstream.json();
    const items = Array.isArray(result) ? result : result.items;
    if (!Array.isArray(items)) {
      sendJson(response, 502, { error: "Onshape returned an unexpected documents response." });
      return;
    }
    const documents = items
      .filter(item => item && typeof item.id === "string")
      .map(item => ({
        id: item.id,
        name: typeof item.name === "string" ? item.name : "Untitled document",
        workspaceId: typeof item.defaultWorkspace?.id === "string" ? item.defaultWorkspace.id : ""
      }));
    sendJson(response, 200, { documents });
  } catch (error) {
    console.error("Onshape API request failed:", error.message);
    sendJson(response, 502, { error: "Could not connect to Onshape. Try again in a moment." });
  }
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
        role: message.role === "model" ? "assistant" : "user",
        content: message.parts.map(part => part.text).join("")
      }))
    ];
    const upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
        "HTTP-Referer": "http://localhost",
        "X-Title": "Orbit AI Workspace"
      },
      body: JSON.stringify({ model: MODEL, messages, temperature: 0.4, max_tokens: 8192 }),
      signal: AbortSignal.timeout(45_000)
    });

    if (!upstream.ok) {
      console.error("OpenRouter request failed with status:", upstream.status);
      sendJson(response, 502, { error: "The AI provider could not complete the request. Check backend configuration, model availability, or provider quota." });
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

  const oauthStart = pathname.match(/^\/auth\/google$/);
  if (oauthStart && request.method === "GET") {
    await handleOAuthStart(oauthStart[1], response);
    return;
  }
  const oauthCallback = pathname.match(/^\/auth\/google\/callback$/);
  if (oauthCallback && request.method === "GET") {
    await handleOAuthCallback(oauthCallback[1], requestUrl, response);
    return;
  }
  if (pathname === "/auth/email/callback" && request.method === "GET") {
    await handleSupabaseEmailCallback(requestUrl, response);
    return;
  }
  if (pathname === "/api/email-sign-in") {
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendJson(response, 405, { error: "Use POST for email sign-in requests." });
      return;
    }
    await handleEmailSignIn(request, response);
    return;
  }
  if (pathname === "/api/onshape/documents") {
    if (!getSession(request)) {
      sendJson(response, 401, { error: "Sign in required." });
      return;
    }
    if (request.method !== "GET") {
      response.setHeader("Allow", "GET");
      sendJson(response, 405, { error: "Use GET to list Onshape documents." });
      return;
    }
    await handleOnshapeDocuments(request, response);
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
