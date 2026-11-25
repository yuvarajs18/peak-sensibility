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

// "Groq" (gsk_… keys: Qwen, GPT-OSS) and "Grok" (xai-… keys) are easy to mix up.
// Keys carry their company's prefix, so put a key in the right slot if it landed in the other one.
(function fixGroqGrokMixup() {
  const e = process.env;
  const looksGroq = (k) => /^gsk_/.test(k || "");
  const looksXai = (k) => /^xai-/.test(k || "");
  if (looksGroq(e.XAI_API_KEY)) {
    if (!e.GROQ_API_KEY) e.GROQ_API_KEY = e.XAI_API_KEY;
    delete e.XAI_API_KEY; // a Groq key never works for Grok
    console.warn("  ⚠  XAI_API_KEY holds a Groq key (gsk_…): using it for Groq (Qwen, GPT-OSS), not Grok. Rename it to GROQ_API_KEY.");
  }
  if (looksXai(e.GROQ_API_KEY)) {
    if (!e.XAI_API_KEY) e.XAI_API_KEY = e.GROQ_API_KEY;
    delete e.GROQ_API_KEY;
    console.warn("  ⚠  GROQ_API_KEY holds an xAI key (xai-…): using it for Grok. Rename it to XAI_API_KEY.");
  }
})();

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = join(import.meta.dirname, "public");
const MAX_TOKENS = Number(process.env.MAX_TOKENS || 2048);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 90000); // give up on a model after 90s

// ---------- Scaling & protection settings (see SCALING.md) ----------
// WORKERS: how many copies of the server to run on this machine ("auto" = one per CPU core)
const WORKERS = process.env.WORKERS === "auto" ? os.availableParallelism() : Math.max(1, Number(process.env.WORKERS || 1));
// TRUST_PROXY: number of proxies/load balancers in front of the app. Only then is X-Forwarded-For trusted.
// On Vercel the app always sits behind exactly one Vercel proxy, so that is the default there.
const TRUST_PROXY = Number(process.env.TRUST_PROXY ?? (process.env.VERCEL ? 1 : 0));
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

// ---------- Provider adapters (streaming) ----------
// Every adapter has the same shape:
//   (model, history, system, onDelta, signal) => Promise<full answer text>
// history = [{role:"user"|"assistant", content}]; onDelta(text) is called for each new chunk.

// Reads a Server-Sent Events response and yields each "data:" payload
async function* sseData(res) {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  }
}

// Turns a provider's error into a message that is safe to show the public.
// Provider messages can contain account/organisation IDs, billing links or key hints,
// so visitors get a plain sentence and the full detail only goes to the server log.
async function failure(res) {
  const text = await res.text();
  let detail = text.slice(0, 500);
  try { const j = JSON.parse(text); detail = j.error?.message || j.message || j.detail || detail; } catch {}
  const publicMsg = {
    400: "This model couldn't handle that request. Try rephrasing your question.",
    429: "This model is busy right now. Try again in a minute or pick another model.",
    500: "This model had a problem answering. Try again in a moment.",
    503: "This model is overloaded right now. Try again shortly or pick another model.",
  }[res.status] || "This model is temporarily unavailable. Try another model or try again later.";
  console.error(`[provider] ${res.status} from ${new URL(res.url).host}: ${detail}`);
  const err = new Error(publicMsg);
  err.status = res.status;
  return err;
}

// A message may carry one photo as a data URL ("data:image/jpeg;base64,...")
function splitDataUrl(url) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(url || "");
  return m ? { mime: m[1], data: m[2] } : null;
}
const toOpenAI = (m) => m.image
  ? { role: m.role, content: [{ type: "text", text: m.content }, { type: "image_url", image_url: { url: m.image } }] }
  : { role: m.role, content: m.content };
const toAnthropic = (m) => {
  const img = splitDataUrl(m.image);
  return img
    ? { role: m.role, content: [{ type: "image", source: { type: "base64", media_type: img.mime, data: img.data } }, { type: "text", text: m.content }] }
    : { role: m.role, content: m.content };
};
const toGemini = (m) => {
  const img = splitDataUrl(m.image);
  return { role: m.role === "assistant" ? "model" : "user", parts: [...(img ? [{ inline_data: { mime_type: img.mime, data: img.data } }] : []), { text: m.content }] };
};

// OpenAI and every OpenAI-compatible API: OpenRouter, Groq, xAI, DeepSeek, Mistral, Perplexity…
function openAICompatible(baseUrl, keyEnv, { maxTokens = MAX_TOKENS, tokenParam = "max_tokens", headers = {} } = {}) {
  return async (model, history, system, onDelta, signal) => {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env[keyEnv]}`, ...headers },
      body: JSON.stringify({ model, stream: true, [tokenParam]: maxTokens, messages: [{ role: "system", content: system }, ...history.map(toOpenAI)] }),
    });
    if (!res.ok) throw await failure(res);
    let full = "";
    for await (const data of sseData(res)) {
      if (data === "[DONE]") break;
      let j; try { j = JSON.parse(data); } catch { continue; }
      if (j.error) { console.error(`[provider] stream error: ${j.error.message}`); throw new Error("This model stopped part-way through. Try again or pick another model."); }
      const t = j.choices?.[0]?.delta?.content;
      if (t) { full += t; onDelta(t); }
    }
    return full;
  };
}

async function callAnthropic(model, history, system, onDelta, signal) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: MAX_TOKENS, system, messages: history.map(toAnthropic), stream: true }),
  });
  if (!res.ok) throw await failure(res);
  let full = "";
  for await (const data of sseData(res)) {
    let j; try { j = JSON.parse(data); } catch { continue; }
    if (j.type === "error") { console.error(`[provider] Claude stream error: ${j.error?.message}`); throw new Error("Claude stopped part-way through. Try again or pick another model."); }
    if (j.type === "content_block_delta" && j.delta?.type === "text_delta") { full += j.delta.text; onDelta(j.delta.text); }
  }
  return full;
}

async function geminiOnce(model, history, system, onDelta, signal) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const res = await fetch(url, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: history.map(toGemini),
      generationConfig: { maxOutputTokens: MAX_TOKENS },
    }),
  });
  if (!res.ok) throw await failure(res);
  let full = "";
  for await (const data of sseData(res)) {
    let j; try { j = JSON.parse(data); } catch { continue; }
    const t = (j.candidates?.[0]?.content?.parts || []).map((x) => x.text || "").join("");
    if (t) { full += t; onDelta(t); }
  }
  return full;
}

// Google's free tier has small per-model daily quotas (e.g. 20 requests/day) and is often
// "overloaded" (Google can hold a request ~30s before saying so). Each model has its own
// quota, so if one is out, overloaded, or silent for GEMINI_FIRST_TEXT_MS, we try the next,
// but only if nothing has been shown to the visitor yet.
const GEMINI_FIRST_TEXT_MS = Number(process.env.GEMINI_FIRST_TEXT_MS || 12000);
const GEMINI_FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS || "gemini-flash-latest,gemini-3.5-flash-lite,gemini-3.1-flash-lite")
  .split(",").map((m) => m.trim()).filter(Boolean);

async function callGemini(model, history, system, onDelta, signal) {
  const chain = [...new Set([model, ...GEMINI_FALLBACKS])];
  let lastErr;
  for (const [i, m] of chain.entries()) {
    const isLast = i === chain.length - 1;
    let started = false;
    const slow = new AbortController();
    const timer = isLast ? null : setTimeout(() => slow.abort(Object.assign(new Error("no answer yet"), { status: "slow" })), GEMINI_FIRST_TEXT_MS);
    try {
      return await geminiOnce(m, history, system, (t) => {
        if (!started) { started = true; clearTimeout(timer); }
        onDelta(t);
      }, AbortSignal.any([signal, slow.signal]));
    } catch (err) {
      lastErr = slow.signal.aborted ? slow.signal.reason : err;
      const retryable = slow.signal.aborted || [404, 429, 500, 503].includes(err.status);
      if (started || !retryable || signal.aborted || isLast) throw err;
      console.warn(`[gemini] ${m} ${slow.signal.aborted ? `silent for ${GEMINI_FIRST_TEXT_MS / 1000}s` : `unavailable (${err.status})`}, trying ${chain[i + 1]}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// One OpenRouter key reaches almost every model. Used whenever a company's own key isn't set.
// If the key is disabled, deleted or out of credit, OpenRouter models show "Coming soon"
// instead of failing: the key is checked at startup, every 10 minutes, and whenever
// OpenRouter refuses a request with 401/402/403.
const openRouter = { ok: Boolean(process.env.OPENROUTER_API_KEY), checkedAt: 0, reason: "" };
async function checkOpenRouter() {
  if (!process.env.OPENROUTER_API_KEY) return (openRouter.ok = false);
  try {
    const r = await fetch("https://openrouter.ai/api/v1/key", {
      headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
      signal: AbortSignal.timeout(8000),
    });
    openRouter.ok = r.ok;
    openRouter.reason = r.ok ? "" : `key refused (${r.status})`;
  } catch {
    // network hiccup: keep the previous state rather than switching models off
  }
  openRouter.checkedAt = Date.now();
  return openRouter.ok;
}
checkOpenRouter().then((ok) => {
  if (process.env.OPENROUTER_API_KEY && !ok) console.warn(`  ⚠  OpenRouter ${openRouter.reason}: its models will show "Coming soon".`);
});
// (the startup log in startServer waits for this check too)
setInterval(checkOpenRouter, 10 * 60_000).unref();

const openRouterCall = openAICompatible("https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", {
  headers: { "X-Title": "Peak Sensibility", ...(process.env.PUBLIC_URL && { "HTTP-Referer": process.env.PUBLIC_URL }) },
});
async function callOpenRouter(...args) {
  try {
    return await openRouterCall(...args);
  } catch (err) {
    if ([401, 402, 403].includes(err.status)) { openRouter.ok = false; openRouter.reason = `key refused (${err.status})`; }
    throw err;
  }
}

// ---------- Model roster ----------
// Each model uses its company's own key when set ("direct"), otherwise OpenRouter ("or").
// Defaults favour fast, low-cost versions so a free public app stays affordable.
// Override any model with an env var, e.g. OR_CLAUDE=anthropic/claude-sonnet-5.5 or CLAUDE_MODEL=...
const env = process.env;
const PROVIDERS = [
  { id: "chatgpt",    name: "ChatGPT",    vendor: "OpenAI",     logo: "/logos/openai.svg",
    direct: { keyEnv: "OPENAI_API_KEY", model: env.OPENAI_MODEL || "gpt-6-luna", call: openAICompatible("https://api.openai.com/v1", "OPENAI_API_KEY", { tokenParam: "max_completion_tokens" }), vision: true },
    or: env.OR_CHATGPT || "openai/gpt-6-luna" },
  { id: "claude",     name: "Claude",     vendor: "Anthropic",  logo: "/logos/claude.svg",
    direct: { keyEnv: "ANTHROPIC_API_KEY", model: env.CLAUDE_MODEL || "claude-haiku-5-5", call: callAnthropic, vision: true },
    or: env.OR_CLAUDE || "anthropic/claude-haiku-5.5" },
  { id: "gemini",     name: "Gemini",     vendor: "Google",     logo: "/logos/gemini.svg",
    direct: { keyEnv: "GEMINI_API_KEY", model: env.GEMINI_MODEL || "gemini-flash-lite-latest", call: callGemini, vision: true },
    or: env.OR_GEMINI || "google/gemini-3.5-flash-lite" },
  { id: "grok",       name: "Grok",       vendor: "xAI",        logo: "/logos/grok.svg",
    direct: { keyEnv: "XAI_API_KEY", model: env.GROK_MODEL || "grok-4.3", call: openAICompatible("https://api.x.ai/v1", "XAI_API_KEY"), vision: true },
    or: env.OR_GROK || "x-ai/grok-4.3" },
  { id: "perplexity", name: "Perplexity", vendor: "Searches the web", logo: "/logos/perplexity.svg",
    direct: { keyEnv: "PERPLEXITY_API_KEY", model: env.PERPLEXITY_MODEL || "sonar", call: openAICompatible("https://api.perplexity.ai", "PERPLEXITY_API_KEY"), vision: true },
    or: env.OR_PERPLEXITY || "perplexity/sonar" },
  { id: "deepseek",   name: "DeepSeek",   vendor: "DeepSeek",   logo: "/logos/deepseek.svg",
    direct: { keyEnv: "DEEPSEEK_API_KEY", model: env.DEEPSEEK_MODEL || "deepseek-chat", call: openAICompatible("https://api.deepseek.com/v1", "DEEPSEEK_API_KEY") },
    or: env.OR_DEEPSEEK || "deepseek/deepseek-v4.1-flash" },
  { id: "llama",      name: "Llama",      vendor: "Meta",       logo: null,
    or: env.OR_LLAMA || "meta-llama/llama-4-maverick" },
  { id: "qwen",       name: "Qwen",       vendor: "Alibaba",    logo: "/logos/qwen.svg",
    direct: { keyEnv: "GROQ_API_KEY", model: env.QWEN_MODEL || "qwen/qwen3.8-27b", call: openAICompatible("https://api.groq.com/openai/v1", "GROQ_API_KEY", { maxTokens: 1000 }) },
    or: env.OR_QWEN || "qwen/qwen3.8-flash" },
  { id: "mistral",    name: "Mistral",    vendor: "Mistral AI", logo: "/logos/mistral.svg",
    direct: { keyEnv: "MISTRAL_API_KEY", model: env.MISTRAL_MODEL || "mistral-small-latest", call: openAICompatible("https://api.mistral.ai/v1", "MISTRAL_API_KEY") },
    or: env.OR_MISTRAL || "mistralai/mistral-small-2603" },
  { id: "kimi",       name: "Kimi",       vendor: "Moonshot AI", logo: null,
    or: env.OR_KIMI || "moonshotai/kimi-k2.6" },
  { id: "glm",        name: "GLM",        vendor: "Zhipu AI",   logo: null,
    or: env.OR_GLM || "z-ai/glm-5.3-flash" },
  { id: "gptoss",     name: "GPT-OSS",    vendor: "OpenAI · open model", logo: "/logos/openai.svg",
    direct: { keyEnv: "GROQ_API_KEY", model: env.GROQ_MODEL || "openai/gpt-oss-120b", call: openAICompatible("https://api.groq.com/openai/v1", "GROQ_API_KEY") },
    or: env.OR_GPTOSS || "openai/gpt-oss-120b", orVision: false },
  // Ollama runs on the server's own machine: only listed when OLLAMA_MODEL is set
  { id: "ollama",     name: "Ollama",     vendor: "Local",      logo: "/logos/ollama.svg", hiddenUnlessReady: true,
    direct: { keyEnv: "OLLAMA_MODEL", model: env.OLLAMA_MODEL || "llama3.2", call: openAICompatible("http://localhost:11434/v1", "OLLAMA_MODEL") } },
];

// Which route a model takes right now: its own key, OpenRouter, or none.
// With a photo attached, only routes whose model can read images count.
// (OpenRouter defaults all accept images except GPT-OSS; override with orVision if you change one.)
function route(p, { photo = false } = {}) {
  const directOk = p.direct && env[p.direct.keyEnv] && (!photo || p.direct.vision);
  if (directOk) return { via: "direct", model: p.direct.model, call: p.direct.call };
  const orOk = p.or && env.OPENROUTER_API_KEY && openRouter.ok && (!photo || p.orVision !== false);
  if (orOk) return { via: "openrouter", model: p.or, call: callOpenRouter };
  return null;
}
const enabled = () => PROVIDERS.filter((p) => route(p));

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
    if (raw.length > 4_000_000) throw new Error("Request too large");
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
        if (process.env.OPENROUTER_API_KEY && !openRouter.checkedAt) await checkOpenRouter();
        const list = PROVIDERS.filter((p) => !p.hiddenUnlessReady || route(p));
        res.setHeader("cache-control", "no-cache");
        return sendJSON(res, 200, list.map((p) => {
          const r = route(p);
          return { id: p.id, name: p.name, vendor: p.vendor, logo: p.logo, enabled: Boolean(r), model: r?.model || p.or || p.direct?.model, via: r?.via || null, vision: Boolean(route(p, { photo: true })) };
        }));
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

        const { provider, history, style, image } = await readBody(req);
        const p = PROVIDERS.find((x) => x.id === provider);
        if (!Array.isArray(history) || history.length === 0 || history.length > 60) return sendJSON(res, 400, { error: "history is required" });
        if (image && !splitDataUrl(image)) return sendJSON(res, 400, { error: "That photo couldn't be read. Try a JPG or PNG." });
        if (image && image.length > 3_500_000) return sendJSON(res, 413, { error: "That photo is too large. Try a smaller one." });
        if (!p || !route(p)) return sendJSON(res, 400, { error: `${p?.name || "This model"} is not available yet.` });
        const r = route(p, { photo: Boolean(image) });
        if (!r) return sendJSON(res, 400, { error: `${p.name} can't read photos. Pick another model or remove the photo.` });
        // Only plain {role, content} from the client; the photo is attached to the latest question
        const msgs = history.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "") }));
        if (image) msgs[msgs.length - 1].image = image;

        // Stream the answer: event "delta" for each chunk, then "done" or "error"
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",          // tell Nginx not to hold the stream back
          connection: "keep-alive",
        });
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        send("start", { model: r.model, via: r.via });

        // Stop paying for an answer nobody is reading: cancel upstream if the visitor leaves
        const ctrl = new AbortController();
        res.on("close", () => { if (!res.writableEnded) ctrl.abort(new Error("client left")); });
        const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(TIMEOUT_MS)]);
        const started = Date.now();
        let firstMs = null;
        try {
          await r.call(r.model, msgs, systemFor(style), (t) => {
            if (firstMs === null) firstMs = Date.now() - started;
            send("delta", { t });
          }, signal);
          send("done", { ms: Date.now() - started, firstMs });
        } catch (err) {
          if (ctrl.signal.aborted) return; // visitor left; nothing to send
          const known = err.status || err.name === "TimeoutError";
          if (!known) console.error(`[provider] ${p.name} failed: ${err.message}`);
          const msg = err.name === "TimeoutError" ? `${p.name} did not answer within ${TIMEOUT_MS / 1000}s. Try again or pick another model.`
            : known ? err.message : `${p.name} couldn't be reached right now. Try again or pick another model.`;
          send("error", { error: msg });
        }
        return res.end();
      }

      // Static files
      // Work from the path only (hosts like Vercel may add query strings or pass "" for the root)
      let pathname = "/";
      try { pathname = decodeURIComponent(new URL(req.url || "/", "http://x").pathname); } catch {}
      const path = normalize(pathname === "/" || pathname === "" ? "/index.html" : pathname);
      if (path.includes("..")) return sendJSON(res, 400, { error: "bad path" });
      const file = await readFile(join(PUBLIC_DIR, path)).catch(() => null);
      // Safety net for hosts that serve public/ from a CDN instead of bundling it (Vercel)
      if (!file && path === "/index.html") { res.writeHead(302, { location: "/index.html" }); return res.end(); }
      if (!file) return sendJSON(res, 404, { error: "not found", path: pathname });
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

  server.listen(PORT, async () => {
    if (cluster.isWorker && cluster.worker.id !== 1) return; // only log once
    await checkOpenRouter(); // so the list below reflects whether the OpenRouter key works
    const list = enabled();
    console.log(`\n  ⛰  Peak Sensibility running at http://localhost:${PORT}`);
    console.log(list.length
      ? `  Models ready: ${list.map((p) => `${p.name} (${route(p).via === "openrouter" ? "via OpenRouter" : route(p).model})`).join(", ")}`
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
