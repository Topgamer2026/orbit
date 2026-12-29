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

const RATE_WINDOW_MS 
