const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.OPENROUTER_MODEL || "openrouter/free";

const PUBLIC_FILES = {
  "/": ["index.html", "text/html"],
  "/index.html": ["index.html", "text/html"],
  "/styles.css": ["styles.css", "text/css"],
  "/script.js": ["script.js", "text/javascript"],
};

const requests = new Map();

class ClientError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function rateLimit(req) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const entry = requests.get(ip);

  if (!entry || now - entry.start > 60000) {
    requests.set(ip, { start: now, count: 1 });
    return true;
  }

  entry.count++;
  return entry.count <= 15;
}

function systemPrompt(mode) {
  const prompts = {
    general: "You are Orbit, a helpful and accurate AI assistant.",
    coding: "You are an expert coding assistant. Provide complete code and explain setup steps.",
    "ftc-java": "You are an FTC robotics programming assistant. Help users write Java code and explain hardware assumptions.",
    cad: "You generate editable OpenSCAD models. Return complete OpenSCAD code inside a fenced scad code block.",
  };
  return prompts[mode] || prompts.general;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100000) {
      throw new ClientError(413, "Request too large.");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ClientError(400, "Invalid JSON body.");
  }
}

async function handleChat(req, res) {
  if (!API_KEY) {
    return sendJson(res, 503, { error: "OPENROUTER_API_KEY is not configured." });
  }

  if (!rateLimit(req)) {
    return sendJson(res, 429, { error: "Too many requests." });
  }

  let body;
  try {
    if (!String(req.headers["content-type"] || "").includes("application/json")) {
      return sendJson(res, 415, { error: "Expected JSON." });
    }

    body = await readBody(req);

    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 20) {
      throw new ClientError(400, "Invalid conversation length.");
    }

    let totalCharacters = 0;
    const validMessages = body.messages.map((message) => {
      if (
        !message ||
        !["user", "assistant"].includes(message.role) ||
        typeof message.content !== "string"
      ) {
        throw new ClientError(400, "Invalid message.");
      }

      const content = message.content.trim();
      totalCharacters += content.length;

      if (!content || content.length > 20000 || totalCharacters > 80000) {
        throw new ClientError(400, "Conversation is too long.");
      }

      return { role: message.role, content };
    });

    if (validMessages.at(-1).role !== "user") {
      throw new ClientError(400, "Last message must be from the user.");
    }

    const messages = [
      { role: "system", content: systemPrompt(body.model) },
      ...validMessages,
    ];

    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
        "X-Title": "Orbit AI Workspace",
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        temperature: 0.4,
        max_tokens: 2048,
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (!response.ok) {
      const details = await response.text();
      console.error("OpenRouter error:", response.status, details);
      return sendJson(res, 502, { error: "OpenRouter request failed." });
    }

    const data = await response.json();
    const reply = data.choices?.[0]?.message?.content;

    if (typeof reply !== "string" || !reply.trim()) {
      return sendJson(res, 502, { error: "The AI returned no text." });
    }

    return sendJson(res, 200, { reply });
  } catch (error) {
    if (error instanceof ClientError) {
      return sendJson(res, error.status, { error: error.message });
    }
    console.error("Backend error:", error);
    return sendJson(res, 502, { error: "The AI service is unavailable." });
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'"
  );

  const pathname = new URL(req.url, "http://localhost").pathname;

  if (pathname === "/api/chat") {
    if (req.method !== "POST") {
      return sendJson(res, 405, { error: "Use POST." });
    }
    return handleChat(req, res);
  }

  const file = PUBLIC_FILES[pathname];
  if (!file || !["GET", "HEAD"].includes(req.method)) {
    res.writeHead(404);
    return res.end("Not found");
  }

  try {
    const content = await fs.promises.readFile(path.join(__dirname, file[0]));
    res.writeHead(200, { "Content-Type": file[1] });
    res.end(req.method === "HEAD" ? undefined : content);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
});

server.listen(PORT, () => {
  console.log(`Orbit running on port ${PORT}`);
});
