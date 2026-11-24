# Scaling Peak Sensibility for high traffic

## How it fits together

```
visitors ──► Cloudflare (optional) ──► Nginx load balancer ──► app copy 1 ─┐
                                        flood guard           app copy 2 ─┼──► AI providers
                                        failover              app copy 3 ─┘    (OpenAI, Google, Groq…)
                                                                   │
                                                                 Redis  (shared rate-limit counts)
```

- **The app keeps no user data.** Chats, profiles and history live in each visitor's browser,
  so any copy can answer any request. Add copies to handle more traffic.
- **Nginx** spreads requests across the copies, retries on another copy if one fails, and
  blocks floods (10 API requests a second per IP).
- **Redis** holds the rate-limit counts so every copy enforces the same limits.

## Rate limits

Counted per visitor IP, on model calls (a question to 3 models = 3 calls):

| Setting | Default | Meaning |
|---|---|---|
| `RATE_LIMIT_PER_MINUTE` | 15 | about 5 questions a minute |
| `RATE_LIMIT_PER_HOUR` | 90 | about 30 questions an hour |
| `GLOBAL_DAILY_LIMIT` | 0 (off) | total calls per day for the whole site, a budget guard |

Visitors over a limit get a friendly "please wait N minutes" message. If Redis goes down,
requests are let through (logged) rather than taking the site offline.

## Run it locally with Docker

```bash
docker compose up -d --build          # 3 app copies + Redis + Nginx on http://localhost:8080
docker compose up -d --scale app=6    # more copies; Nginx finds them automatically
docker compose logs -f app            # watch the app
docker compose down                   # stop everything
```

Your API keys are read from `.env` at runtime and are never copied into the image.

## Settings for any host

| Setting | Use |
|---|---|
| `WORKERS=auto` | use every CPU core on one machine (single server, no Docker scaling) |
| `TRUST_PROXY=1` | when exactly one proxy/load balancer sits in front, so the real visitor IP is used |
| `REDIS_URL` | required when more than one copy or worker runs, otherwise each keeps its own counts |

Health check for load balancers: `GET /healthz` (returns 503 while a copy is shutting down,
so traffic drains away from it during deploys).

## Hosting options

- **Render / Railway / Fly.io:** deploy the `Dockerfile`, set the environment variables, add a
  managed Redis, set the instance count. Their built-in load balancer replaces Nginx; set
  `TRUST_PROXY=1`.
- **Your own server (VPS):** copy the folder, `docker compose up -d --build`, point your domain
  at port 8080 (or change it to 80/443 with HTTPS in front).
- **Cloudflare in front (recommended, free plan):** caches the logos and icons, absorbs attacks,
  and can add its own rate-limit rules. If you add it, set `TRUST_PROXY=2` (Cloudflare + Nginx).

## What was tested

- Requests spread evenly across 3 copies (10 / 10 / 10 of 30).
- Per-visitor limits shared through Redis across copies; a faked `X-Forwarded-For` doesn't reset them.
- 60 requests at once from one visitor: 15 allowed, 45 blocked.
- A copy killed mid-traffic: 40 / 40 requests still answered.
- All copies restarted one by one (a deploy): 60 / 60 requests answered.
- A server stopped mid-answer finishes that answer before exiting.

## The real bottleneck: AI provider limits

More servers don't raise the AI companies' limits. Groq's free plan, for example, allows
1,000 output tokens a minute for Qwen, which a single user can exceed. For real traffic you
need paid plans with spending caps set in each provider's dashboard.
