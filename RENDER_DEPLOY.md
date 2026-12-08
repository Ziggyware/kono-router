# Deploying kono-router to Render

## Quick Deploy

1. **Push to GitHub** (if not already):
   ```bash
   git init
   git add .
   git commit -m "kono-router for Render"
   git remote add origin <your-github-repo>
   git push -u origin main
   ```

2. **Create on Render**:
   - Go to Render Dashboard → New → Web Service
   - Connect your GitHub repo
   - Render will detect the `Dockerfile` automatically
   - Click "Create Web Service"

## Required Environment Variables on Render

Set these in Render Dashboard → Environment:

| Variable | Required | Description |
|----------|----------|-------------|
| `ROUTER_API_KEY` | No | API key for unlimited requests (without it, 50 req/day free tier per IP) |
| `TURSO_DATABASE_URL` | **Recommended** | Turso libSQL URL for persistent KV state (conversations, forged tools, learning) |
| `TURSO_AUTH_TOKEN` | **Recommended** | Turso auth token |

**Without Turso**: State falls back to in-memory (volatile — data lost on restart/redeploy).

## Setting up Turso (for persistent state)

```bash
# 1. Install Turso CLI
curl -sSfL https://get.turso.tech/install.sh | bash

# 2. Authenticate
turso auth login

# 3. Create database
turso db create kono-router

# 4. Get connection details
turso db show kono-router --url
turso db tokens create kono-router
```

Add the URL and token to Render environment variables.

## Health Check

The app exposes `GET /health` at `https://kono-router.onrender.com/health` — Render uses this for health checks.

## Notes

- **Port**: App reads `$PORT` from environment (falls back to 8000) — Render sets this automatically
- **Build**: Uses `Dockerfile` with `deno install` (builds npm deps)
- **Start**: `deno task start` → `deno run --unstable-kv --unstable-cron -A main.ts`
- **Cron jobs** (canary-probe, tail-resurrection, tool-evolution): Run via `Deno.cron` — may not execute on Render Free tier (no cron support). Consider external cron if needed.

## Verify Deployment

```bash
# Health check
curl https://kono-router.onrender.com/health

# Models list
curl https://kono-router.onrender.com/v1/models

# Chat completion (free tier: 50/day)
curl -X POST https://kono-router.onrender.com/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"kono-fast","messages":[{"role":"user","content":"Hello"}]}'
```

## Troubleshooting

| Issue | Fix |
|-------|-----|
| Build fails | Check Render build logs; ensure `deno install` succeeds |
| App crashes on start | Check Render runtime logs; verify env vars |
| State not persisting | Set `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` |
| 429 Rate limited | Provide `ROUTER_API_KEY` or wait for free tier reset (UTC midnight) |
| Health check fails | Verify `/health` returns 200 JSON |

## Local Development

```bash
# Install Deno
# Run with KV + cron
deno task dev

# Or with Docker
docker build -t kono-router .
docker run -p 8000:8000 -e TURSO_DATABASE_URL=... -e TURSO_AUTH_TOKEN=... kono-router
```