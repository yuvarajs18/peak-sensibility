// Peak Sensibility — ask every top AI model at once, adopt the answer you like.
// Zero dependencies: Node 20+ (built-in fetch + http). Run: npm start
import http from "node:http";
import cluster from "node:cluster";
import os from "node:os";
import { createLimiter } from "./lib/ratelimit.js";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";

// Load .env (simple KEY=value lines) without any dependency
const envPath = join(import.meta.dirname, ".env");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = join(import.meta.dirname, "public");
const MAX_TOKENS = Number(process.env.MAX_TOKENS || 2048);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 90000); // give up on a model after 90s

// ---------- Scaling & protection settings (see SCALING.md) ----------
// WORKERS: how many copies of the server to run on this machine ("auto" = one per CPU core)
const WORKERS = process.env.WORKERS === "auto" ? os.availableParallelism() : Math.max(1, Number(process.env.WORKERS || 1));
// TRUST_PROXY: number of proxies/load balancers in front of the app. Only then is X-Forwarded-For trusted.
const TRUST_PROXY = Number(process.env.TRUST_PROXY || 0);
// Limits count model calls: one question to 3 models = 3 calls.
const limiter = createLimiter({
  redisUrl: process.env.REDIS_URL,
  rules: [
    { name: "min",  scope: "client", windowMs: 60_000,     limit: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 15) },   // ≈ 5 questions/minute
    { name: "hour", scope: "client", windowMs: 3_600_000,  limit: Number(process.env.RATE_LIMIT_PER_HOUR ?? 90) },     // ≈ 30 questions/hour
    { name: "day",  scope: "global", windowMs: 86_400_000, limit: Number(process.env.GLOBAL_DAILY_LIMIT ?? 0) },       // whole-site budget cap, 0 = off
  ],
});

const SYSTEM_PROMPT =
  "You are one of several AI models answering the same question inside Peak Sensibility. " +
  "The user will compare answers and adopt the one that suits them best, so answer in your own natural style. " +
  "Use Markdown. Write math with LaTeX: $...$ inline and $$...$$ for display.";

const STYLES = {
  "step-by-step": "The user prefers step-by-step explanations: number each step and explain why it works.",
  "concise": "The user prefers concise answers: give the result first and keep it short.",
  "simple": "The user prefers simple explanations: use plain words and everyday examples, like a friendly teacher.",
  "detailed": "The user prefers detailed answers: cover the reasoning, alternatives and common mistakes.",
};
const systemFor = (style) => (STYLES[style] ? `${SYSTEM_PROMPT}\n${STYLES[style]}` : SYSTEM_PROMPT);

// ---------- Provider adapters ----------
// Each adapter takes (model, history) where history = [{role:"user"|"assistant", content}]
// and returns the answer text.

async function callAnthropic(model, history, system) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model, max_tokens: MAX_TOKENS, system, messages: history }),
  });
  const data = await parse(res);
  return data.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

// Works for OpenAI and any OpenAI-compatible API (xAI Grok, DeepSeek, ...)
function openAICompatible(baseUrl, keyEnv, maxTokens) {
  return async (model, history, system) => {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env[keyEnv]}` },
      body: JSON.stringify({ model, ...(maxTokens && { max_tokens: maxTokens }), messages: [{ role: "system", content: system }, ...history] }),
    });
    const data = await parse(res);
    return data.choices[0].message.content;
  };
}

async function callGemini(model, history, system) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: history.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
    }),
  });
  const data = await parse(res);
  return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
}

async function parse(res) {
  const text = await res.text();
  if (!res.ok) {
    // Pull out the provider's human-readable message instead of the raw JSON
    let msg = text.slice(0, 300);
    try { const j = JSON.parse(text); msg = j.error?.message || j.message || j.detail || msg; } catch {}
    const hint = { 401: "The API key was rejected. Check it in .env.", 429: "Rate limit reached. Wait a minute and try again.", 503: "The model is overloaded right now. Try again shortly." }[res.status];
    throw new Error(hint ? `${hint} (${msg})` : `Error ${res.status}: ${msg}`);
  }
  return JSON.parse(text);
}

// ---------- Model roster ----------
// tier "main": the 7 headline models, always listed (greyed out in the app until a key is added)
// tier "free": extra free models, listed only when their key is present
const PROVIDERS = [
  { id: "chatgpt", logo: "/logos/openai.svg",    tier: "main", name: "ChatGPT",    vendor: "OpenAI",     color: "#10a37f", keyEnv: "OPENAI_API_KEY",     model: process.env.OPENAI_MODEL     || "gpt-5",               call: openAICompatible("https://api.openai.com/v1", "OPENAI_API_KEY") },
  { id: "claude", logo: "/logos/claude.svg",     tier: "main", name: "Claude",     vendor: "Anthropic",  color: "#d97757", keyEnv: "ANTHROPIC_API_KEY",  model: process.env.CLAUDE_MODEL     || "claude-opus-5-5",     call: callAnthropic },
  { id: "gemini", logo: "/logos/gemini.svg",     tier: "main", name: "Gemini",     vendor: "Google",     color: "#4285f4", keyEnv: "GEMINI_API_KEY",     model: process.env.GEMINI_MODEL     || "gemini-flash-latest", call: callGemini },
  { id: "grok", logo: "/logos/grok.svg",       tier: "main", name: "Grok",       vendor: "xAI",        color: "#a1a1aa", keyEnv: "XAI_API_KEY",        model: process.env.GROK_MODEL       || "grok-4",              call: openAICompatible("https://api.x.ai/v1", "XAI_API_KEY") },
  { id: "perplexity", logo: "/logos/perplexity.svg", tier: "main", name: "Perplexity", vendor: "Perplexity", color: "#20b8cd", keyEnv: "PERPLEXITY_API_KEY", model: process.env.PERPLEXITY_MODEL || "sonar",               call: openAICompatible("https://api.perplexity.ai", "PERPLEXITY_API_KEY") },
  { id: "deepseek", logo: "/logos/deepseek.svg",   tier: "main", name: "DeepSeek",   vendor: "DeepSeek",   color: "#4d6bfe", keyEnv: "DEEPSEEK_API_KEY",   model: process.env.DEEPSEEK_MODEL   || "deepseek-chat",       call: openAICompatible("https://api.deepseek.com/v1", "DEEPSEEK_API_KEY") },
  // Ollama runs on your own computer, no key needed: enabled when OLLAMA_MODEL is set
  { id: "ollama", logo: "/logos/ollama.svg",     tier: "main", name: "Ollama",     vendor: "Local",      color: "#e5e5e5", keyEnv: "OLLAMA_MODEL",       model: process.env.OLLAMA_MODEL     || "llama3.2",            call: openAICompatible("http://localhost:11434/v1", "OLLAMA_MODEL") },
  // --- Free extras ---
  { id: "groq", logo: "/logos/openai.svg",       tier: "free", name: "GPT-OSS",    vendor: "OpenAI · open model", color: "#f55036", keyEnv: "GROQ_API_KEY",      model: process.env.GROQ_MODEL       || "openai/gpt-oss-120b", call: openAICompatible("https://api.groq.com/openai/v1", "GROQ_API_KEY") },
  { id: "qwen", logo: "/logos/qwen.svg",       tier: "free", name: "Qwen",       vendor: "Alibaba", color: "#615ced", keyEnv: "GROQ_API_KEY",      model: process.env.QWEN_MODEL       || "qwen/qwen3.8-27b",    call: openAICompatible("https://api.groq.com/openai/v1", "GROQ_API_KEY", 1000) },
  { id: "mistral", logo: "/logos/mistral.svg",    tier: "free", name: "Mistral",    vendor: "Mistral AI", color: "#fa520f", keyEnv: "MISTRAL_API_KEY", model: process.env.MISTRAL_MODEL   || "mistral-small-latest", call: openAICompatible("https://api.mistral.ai/v1", "MISTRAL_API_KEY") },
  { id: "openrouter", logo: "/logos/openrouter.svg", tier: "free", name: "OpenRouter", vendor: "OpenRouter", color: "#6467f2", keyEnv: "OPENROUTER_API_KEY", model: process.env.OPENROUTER_MODEL || "deepseek/deepseek-chat-v3-0324:free", call: openAICompatible("https://openrouter.ai/api/v1", "OPENROUTER_API_KEY") },
];
const enabled = () => PROVIDERS.filter((p) => process.env[p.keyEnv]);

// ---------- HTTP server ----------
const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".json": "application/json", ".webmanifest": "application/manifest+json",
};

function sendJSON(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("Request too large");
  }
  return JSON.parse(raw || "{}");
}

// Real visitor IP. Behind a load balancer the socket address is the balancer's, so we read
// X-Forwarded-For, but only the entry added by our own trusted proxy (clients can fake the rest).
function clientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (TRUST_PROXY > 0 && xff) {
    const hops = String(xff).split(",").map((s) => s.trim()).filter(Boolean);
    const ip = hops[Math.max(0, hops.length - TRUST_PROXY)];
    if (ip) return ip;
  }
  return req.socket.remoteAddress || "unknown";
}

function humanWait(sec) {
  if (sec < 90) return `${sec} seconds`;
  const min = Math.ceil(sec / 60);
  return min < 90 ? `${min} minutes` : `${Math.ceil(min / 60)} hours`;
}

function cacheHeader(path) {
  if (path.startsWith("/logos/") || path.startsWith("/icons/")) return "public, max-age=604800"; // 1 week
  return "no-cache"; // html/js/css: always revalidate so updates show up immediately
}

let shuttingDown = false;

function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      // Load balancers poll this. Returns 503 while shutting down so traffic drains to other copies.
      if (req.method === "GET" && req.url === "/healthz") {
        return sendJSON(res, shuttingDown ? 503 : 200, { ok: !shuttingDown, instance: os.hostname(), pid: process.pid, uptime: Math.round(process.uptime()), limiter: limiter.kind });
      }

      // Shows the caller how the app sees them: used once after deploying to set TRUST_PROXY
      // (how many proxies sit in front). Only reveals the caller's own address.
      if (req.method === "GET" && req.url === "/api/whoami") {
        const xff = String(req.headers["x-forwarded-for"] || "");
        return sendJSON(res, 200, { ip: clientIp(req), forwardedHops: xff ? xff.split(",").length : 0, trustProxy: TRUST_PROXY });
      }

      if (req.method === "GET" && req.url === "/api/models") {
        const list = PROVIDERS.filter((p) => p.tier === "main" || process.env[p.keyEnv]);
        return sendJSON(res, 200, list.map(({ id, logo, tier, name, vendor, color, model, keyEnv }) =>
          ({ id, logo, tier, name, vendor, color, model, enabled: Boolean(process.env[keyEnv]) })));
      }

      // POST /api/ask  { provider: "claude", history: [{role, content}, ...], style?: "concise" }
      if (req.method === "POST" && req.url === "/api/ask") {
        const rl = await limiter.check(clientIp(req));
        if (rl.limit) {
          res.setHeader("RateLimit-Limit", rl.limit);
          res.setHeader("RateLimit-Remaining", rl.remaining);
        }
        if (!rl.ok) {
          res.setHeader("Retry-After", rl.retryAfterSec);
          const msg = rl.rule.scope === "global"
            ? "Peak Sensibility has reached today's limit for everyone. Please come back tomorrow."
            : `You've asked a lot in a short time. Please wait ${humanWait(rl.retryAfterSec)} and try again.`;
          return sendJSON(res, 429, { error: msg, retryAfter: rl.retryAfterSec });
        }

        const { provider, history, style } = await readBody(req);
        const p = enabled().find((x) => x.id === provider);
        if (!p) return sendJSON(res, 400, { error: `Model "${provider}" is not available yet.` });
        if (!Array.isArray(history) || history.length === 0 || history.length > 60) return sendJSON(res, 400, { error: "history is required" });
        const started = Date.now();
        try {
          const answer = await p.call(p.model, history, systemFor(style));
          return sendJSON(res, 200, { answer, ms: Date.now() - started });
        } catch (err) {
          const msg = err.name === "TimeoutError" ? `${p.name} did not answer within ${TIMEOUT_MS / 1000}s. Try again or pick another model.` : err.message;
          return sendJSON(res, 502, { error: msg });
        }
      }

      // Static files
      const path = normalize(req.url === "/" ? "/index.html" : req.url.split("?")[0]);
      if (path.includes("..")) return sendJSON(res, 400, { error: "bad path" });
      const file = await readFile(join(PUBLIC_DIR, path)).catch(() => null);
      if (!file) return sendJSON(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": MIME[extname(path)] || "application/octet-stream", "cache-control": cacheHeader(path) });
      res.end(file);
    } catch (err) {
      sendJSON(res, 500, { error: err.message });
    }
  });

  // AI answers can take a while; keep the connection open a bit longer than the model timeout
  server.requestTimeout = TIMEOUT_MS + 30_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000; // longer than typical load balancer idle timeouts (60s)

  server.listen(PORT, () => {
    if (cluster.isWorker && cluster.worker.id !== 1) return; // only log once
    const list = enabled();
    console.log(`\n  ⛰  Peak Sensibility running at http://localhost:${PORT}`);
    console.log(list.length
      ? `  Models enabled: ${list.map((p) => `${p.name} (${p.model})`).join(", ")}`
      : "  ⚠  No API keys found. Copy .env.example to .env and add at least one key.");
    console.log(`  Workers: ${WORKERS} · Rate limit store: ${limiter.kind} · Trusted proxies: ${TRUST_PROXY}\n`);
  });

  // Graceful shutdown: stop taking new requests, let in-flight answers finish, then exit.
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), TIMEOUT_MS + 5_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// ---------- Cluster: one worker per core when WORKERS > 1 ----------
if (WORKERS > 1 && cluster.isPrimary) {
  if (!process.env.REDIS_URL) console.warn(`  ⚠  ${WORKERS} workers without REDIS_URL: each keeps its own rate-limit counts, so visitors get up to ${WORKERS}× the limit.`);
  let stopping = false;
  for (let i = 0; i < WORKERS; i++) cluster.fork();
  cluster.on("exit", (w, code, signal) => {
    if (stopping) return;
    console.error(`  worker ${w.process.pid} exited (${signal || code}), starting a new one`);
    cluster.fork();
  });
  const stopAll = () => {
    stopping = true;
    for (const w of Object.values(cluster.workers)) w.process.kill("SIGTERM");
    setTimeout(() => process.exit(0), TIMEOUT_MS + 10_000).unref();
    cluster.on("exit", () => { if (!Object.keys(cluster.workers).length) process.exit(0); });
  };
  process.on("SIGTERM", stopAll);
  process.on("SIGINT", stopAll);
} else {
  startServer();
}
