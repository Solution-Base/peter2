# Running with Docker

The repo ships a multi-stage `Dockerfile` (Next.js standalone output,
runs as a non-root user) and a `docker-compose.yml` with a single
`app` service. Supabase is external — point the app at your hosted
(or self-hosted) Supabase project via env vars; no database container
is included.

## Quick start

1. Copy the env template and fill it in:

   ```bash
   cp .env.local.example .env.local
   ```

2. Build and start (the `--env-file` flag is required — Compose only
   reads `.env` by default for `${VAR}` substitution, and this project
   keeps its config in `.env.local`):

   ```bash
   docker compose --env-file .env.local up --build -d
   ```

3. The app is served on [http://localhost:3000](http://localhost:3000)
   (publish it elsewhere with `HOST_PORT=8080` in `.env.local`).

> Use `HOST_PORT`, not `PORT`, to move the published port. `PORT` is
> what the server listens on _inside_ the container, and `env_file`
> would inject it there — leaving the app on a port the mapping and
> the healthcheck don't target. Compose pins it to 3000 for that
> reason.

## Build-time vs runtime variables

- `NEXT_PUBLIC_*` variables are **inlined into the client bundle at
  build time**. They are passed as Docker build args by
  `docker-compose.yml`. If you change any of them, rebuild:
  `docker compose --env-file .env.local up --build -d`.
- Everything else (`SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`,
  `META_APP_SECRET`, …) is read at **runtime** from `.env.local` via
  `env_file` and is never baked into the image — safe to change with
  just a container restart.

## Plain Docker (no Compose)

```bash
docker build \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key \
  -t wacrm .

docker run -d --env-file .env.local -e PORT=3000 -p 3000:3000 wacrm
```

## Logs

```bash
docker compose logs -f app
```

The app writes one line per operational event to stdout, which is what
the default `json-file` driver captures:

```
2026-08-14T09:12:33.041Z  INFO  [webhook] inbound message stored {"conversation":"…","type":"text"}
2026-08-14T09:12:34.900Z  INFO  [send-message] outbound message sent {"wamid":"wamid.…"}
2026-08-14T09:15:02.113Z  INFO  [broadcast] fan-out finished {"sent":42,"of":42,"ms":18402}
```

Verbosity is `LOG_LEVEL` (`debug` | `info` | `warn` | `error`, default
`info`). Errors and warnings go to stderr, everything else to stdout —
both land in `docker logs`.

If the only output you ever see is the Next.js startup banner, check
`LOG_LEVEL` isn't pinned to `warn`/`error`: at those levels a healthy
deployment is genuinely silent, because nothing is going wrong.

## Notes

- Database migrations under `supabase/` are **not** run by the
  container — apply them with the Supabase CLI as described in the
  README.
- Nothing inside the container is scheduled. Scheduled broadcasts only
  start when `GET /api/broadcasts/cron` is called every minute. In
  production the app creates that Supabase cron job itself each time it
  starts (job `peter2-broadcasts`, see Integrations → Cron), through
  `setup_cron_jobs` from migration 051. It needs migration 051 applied,
  `AUTOMATION_CRON_SECRET` and `NEXT_PUBLIC_SITE_URL` set, and that URL
  reachable from your Supabase project. A broadcast more than
  `BROADCAST_MAX_LATE_HOURS` (default 1) late is not sent: it goes back
  to draft with its recipients, so an outage can't send old broadcasts at
  a surprising time.
- Broadcasts are sent in one continuous run on Docker by default. Set
  `BROADCAST_DELIVERY_MODE=batched` to send them in runs of about four
  minutes that the same cron continues every minute (needs migration
  079); then a broadcast cut off by a restart is continued too. On
  Vercel `batched` is the default. See `.env.local.example`.
- Automation Wait steps and flows are not set up by the app. Point an
  external scheduler at `GET /api/automations/cron` and
  `GET /api/flows/cron`, sending the same secret in the `x-cron-secret`
  header (see `.env.local.example`). All three crons return 503 until
  `AUTOMATION_CRON_SECRET` is set.
