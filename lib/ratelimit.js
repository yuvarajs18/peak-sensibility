// Rate limiting for Peak Sensibility, with no npm dependencies.
//
// Fixed-window counters, e.g. "90 model calls per visitor per hour".
// One question = one call per selected model (up to 3), so 90 calls/hour ≈ 30 questions.
//
// Store:
//   - Memory (default): fine for a single server process.
//   - Redis (set REDIS_URL): needed when several servers or workers sit behind a load
//     balancer, so every copy sees the same counts.
import net from "node:net";
import tls from "node:tls";

// ---------- Minimal Redis client (RESP protocol), enough for INCR / PEXPIRE / PTTL ----------
export class TinyRedis {
  constructor(url) {
    const u = new URL(url);
    this.opts = {
      host: u.hostname,
      port: Number(u.port || 6379),
      password: decodeURIComponent(u.password || ""),
      username: decodeURIComponent(u.username || ""),
      tls: u.protocol === "rediss:",
    };
    this.sock = null;
    this.queue = [];       // pending { resolve, reject }
    this.buf = Buffer.alloc(0);
  }

  connect() {
    if (this.sock) return this.ready;
    const { host, port, tls: useTls } = this.opts;
    this.sock = useTls ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    this.sock.setNoDelay(true);
    this.sock.on("data", (d) => this.onData(d));
    const fail = (err) => {
      const pending = this.queue.splice(0);
      pending.forEach((p) => p.reject(err || new Error("Redis connection closed")));
      this.sock?.destroy();
      this.sock = null;
      this.buf = Buffer.alloc(0);
    };
    this.sock.on("error", fail);
    this.sock.on("close", () => fail());
    this.ready = new Promise((resolve, reject) => {
      this.sock.once(useTls ? "secureConnect" : "connect", resolve);
      this.sock.once("error", reject);
    }).then(() => {
      const { password, username } = this.opts;
      if (password) return this.raw(username ? ["AUTH", username, password] : ["AUTH", password]);
    });
    return this.ready;
  }

  async cmd(...args) {
    await this.connect();
    return this.raw(args);
  }

  raw(args) {
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      let out = `*${args.length}\r\n`;
      for (const a of args) {
        const s = String(a);
        out += `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
      }
      this.sock.write(out);
    });
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length) {
      const parsed = parseReply(this.buf, 0);
      if (!parsed) return; // wait for more bytes
      this.buf = this.buf.subarray(parsed.end);
      const p = this.queue.shift();
      if (!p) continue;
      parsed.value instanceof Error ? p.reject(parsed.value) : p.resolve(parsed.value);
    }
  }

  close() { this.sock?.end(); }
}

function parseReply(buf, i) {
  const nl = buf.indexOf("\r\n", i);
  if (nl === -1) return null;
  const type = String.fromCharCode(buf[i]);
  const line = buf.toString("utf8", i + 1, nl);
  const next = nl + 2;
  if (type === "+") return { value: line, end: next };
  if (type === "-") return { value: new Error(line), end: next };
  if (type === ":") return { value: Number(line), end: next };
  if (type === "$") {
    const len = Number(line);
    if (len === -1) return { value: null, end: next };
    if (buf.length < next + len + 2) return null;
    return { value: buf.toString("utf8", next, next + len), end: next + len + 2 };
  }
  if (type === "*") {
    const n = Number(line);
    if (n === -1) return { value: null, end: next };
    const arr = [];
    let pos = next;
    for (let k = 0; k < n; k++) {
      const r = parseReply(buf, pos);
      if (!r) return null;
      arr.push(r.value);
      pos = r.end;
    }
    return { value: arr, end: pos };
  }
  return { value: new Error(`Unknown Redis reply type ${type}`), end: next };
}

// ---------- Stores ----------
class MemoryStore {
  constructor() {
    this.map = new Map();
    // sweep expired counters every minute so memory doesn't grow forever
    setInterval(() => {
      const now = Date.now();
      for (const [k, v] of this.map) if (v.resetAt <= now) this.map.delete(k);
    }, 60_000).unref();
  }
  async hit(key, windowMs) {
    const now = Date.now();
    let e = this.map.get(key);
    if (!e || e.resetAt <= now) {
      e = { count: 0, resetAt: now + windowMs };
      this.map.set(key, e);
    }
    e.count++;
    return { count: e.count, resetMs: e.resetAt - now };
  }
}

class RedisStore {
  constructor(url) { this.redis = new TinyRedis(url); }
  async hit(key, windowMs) {
    const count = await this.redis.cmd("INCR", key);
    if (count === 1) await this.redis.cmd("PEXPIRE", key, windowMs);
    let ttl = await this.redis.cmd("PTTL", key);
    if (ttl < 0) { // key lost its expiry somehow: put it back
      await this.redis.cmd("PEXPIRE", key, windowMs);
      ttl = windowMs;
    }
    return { count, resetMs: ttl };
  }
}

// ---------- Limiter ----------
// rules: [{ name, limit, windowMs, scope: "client" | "global" }]
export function createLimiter({ rules, redisUrl, prefix = "ps:rl" }) {
  const store = redisUrl ? new RedisStore(redisUrl) : new MemoryStore();
  const active = rules.filter((r) => r.limit > 0);

  return {
    kind: redisUrl ? "redis" : "memory",
    // Returns { ok, retryAfterSec, rule, remaining, limit }
    async check(clientId) {
      let tightest = null;
      for (const r of active) {
        const window = Math.floor(Date.now() / r.windowMs);
        const who = r.scope === "global" ? "all" : clientId;
        const key = `${prefix}:${r.name}:${who}:${window}`;
        let res;
        try {
          res = await store.hit(key, r.windowMs);
        } catch (err) {
          // If Redis is down, let the request through rather than take the whole site offline
          console.error(`[ratelimit] store error, allowing request: ${err.message}`);
          return { ok: true, degraded: true };
        }
        const remaining = Math.max(0, r.limit - res.count);
        if (res.count > r.limit) {
          return { ok: false, rule: r, retryAfterSec: Math.max(1, Math.ceil(res.resetMs / 1000)), remaining: 0, limit: r.limit };
        }
        if (!tightest || remaining < tightest.remaining) tightest = { remaining, limit: r.limit, resetSec: Math.ceil(res.resetMs / 1000) };
      }
      return { ok: true, ...(tightest || {}) };
    },
  };
}
