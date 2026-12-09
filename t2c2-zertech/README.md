# RAKSHA

RAKSHA is a college project with a Vite website, an Express API, a Neon PostgreSQL database, and a Capacitor Android wrapper. The website and Android app use the same API and database. The original Kotlin app source remains in `app/src/main/java`.

## Architecture

```mermaid
flowchart LR
  Web[Vite static website] -->|same-origin /api| API[Express Vercel Function]
  Android[Capacitor Android app] -->|HTTPS /api| API
  API -->|pooled PostgreSQL connection| DB[(Neon PostgreSQL)]
  API -. optional server-only key .-> Gemini[Gemini API]
```

The code targets Vercel Hobby and the Neon Free plan. Keep the deployment on the intended free plans, review each provider's current usage limits, and do not enable paid usage or billing. There is no Cloudflare deployment configuration. The old paid Render configuration was removed so it cannot be selected accidentally.

Fraud detection is rule-based. The full SMS, URL, or caller input is analyzed in memory and is not saved; only the summary is recorded. Gemini chat is optional and requires a server-side `GEMINI_API_KEY` only when enabled.

## Run locally

Install Node.js 24 and the dependencies:

```sh
npm ci
```

Create a Neon project and database. In the Neon **Connect** dialog, select the pooled connection option and copy its connection string. Place it in `.env` as `DATABASE_URL`. Use the pooled hostname (which contains `-pooler`), keep the role and database supplied by Neon, and percent-encode reserved characters in the password. The connection URL must use `sslmode=verify-full`; preserve `channel_binding=require` when it is included in the Neon connection string. No separate CA-certificate environment variable is required; this application uses the TLS settings in the Neon connection URL.

Set `JWT_SECRET` to a random value at least 32 characters long. Keep `.env` private and never commit real database credentials or secrets.

```sh
npm run dev
```

The API initializes the versioned PostgreSQL schema at startup. The schema preserves the SQLite tables, relationships, checks, indexes, cascading foreign keys, and existing password hash format. Bcrypt cost remains 12; JWT issuer and one-hour expiry are unchanged.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | Neon pooled PostgreSQL connection URL with `sslmode=verify-full`. Keep it server-side. |
| `JWT_SECRET` | Yes in production | Random secret of at least 32 characters for existing one-hour JWTs. Keep it stable across deployments; replacing it invalidates existing sessions. |
| `PG_POOL_MAX` | No | Per-function connection cap; defaults to 1 for serverless. |
| `PORT` | No | Local Express port; defaults to 3000. |
| `GEMINI_API_KEY` | No | Optional server-only Gemini chat key. |
| `APP_URL` | No for normal use; recommended for password recovery | Public app origin used in recovery links and allowed by CORS. Use the HTTPS Vercel origin in deployments. |
| `RESEND_API_KEY` | For password recovery | Resend API key, server-side only. |
| `RESEND_FROM_EMAIL` | For password recovery | Sender address verified in Resend. |
| `CORS_ORIGINS` | No | Comma-separated additional browser origins. Same-origin traffic and `https://localhost` are allowed. |
| `RAKSHA_API_BASE_URL` | Android build only | Final HTTPS Vercel origin embedded into the Android site bundle. |

Never use a `VITE_` prefix for secrets. The Vite bundle only embeds `RAKSHA_API_BASE_URL` during Android builds; browser requests use relative `/api` URLs.

## API

JSON errors use `{ "error": { "code": "...", "message": "..." } }`. Authenticated requests use `Authorization: Bearer <token>`. Tokens expire in one hour. Private records are filtered by the authenticated user ID.

| Method and path | Authentication | Purpose |
|---|---|---|
| `GET /api/health` | No | API and PostgreSQL readiness. |
| `POST /api/auth/register` | No | Create account and return a token. |
| `POST /api/auth/login` | No | Verify credentials and return a token. |
| `POST /api/auth/password-reset/request` | No | Request a reset email; always returns the same generic response for valid email addresses. |
| `POST /api/auth/password-reset/confirm` | No | Set a new password using a single-use, expiring reset token. |
| `GET /api/auth/me` | Yes | Return the safe profile for the signed-in user. |
| `GET/POST /api/contacts` | Yes | List or create contacts. |
| `PUT/DELETE /api/contacts/:id` | Yes | Update or delete an owned contact. |
| `POST /api/alerts` | Yes | Record countdown start or its prepared event. |
| `GET /api/alerts` | Yes | Return up to 100 recent alert events. |
| `POST /api/alerts/:id/cancel` | Yes | Atomically append a cancellation event. |
| `POST /api/fraud/scans` | Yes | Analyze input and store its summary and findings. |
| `GET /api/fraud/scans` | Yes | Return up to 100 recent scan summaries. |
| `POST /api/chat` | Yes | Optional Gemini integration. |

Alert finalization uses a transaction that locks the countdown row. A partial unique index also prevents more than one final event if concurrent API requests race. The alert history never claims that a call or SMS was sent.

## Deploy

The Vercel project root must be `t2c2-zertech`. `vercel.json` builds Vite to static `dist` assets and routes `/api/*` to the Express serverless function. Express does not serve the static files in production. Keep the project on Vercel Hobby and the database on the Neon Free plan, subject to each provider's current limits.

Create the Neon project first, enable pooled connections, then create the Vercel Hobby project from the repository and set the project root. In Vercel Production and Preview environment variables, set:

- `DATABASE_URL`: Neon pooled PostgreSQL connection URL from **Connect**. Confirm the hostname contains `-pooler`, keep `sslmode=verify-full`, preserve `channel_binding=require` when present, and keep the value private.
- `JWT_SECRET`: a random secret with at least 32 characters. Keep the existing production value when migrating an already deployed installation, so existing sessions remain valid; do not expose it in the Vite bundle.
- `PG_POOL_MAX`: `1` (optional; this is already the default).
- `GEMINI_API_KEY`: optional; omit to leave chat disabled.
- `RESEND_API_KEY` and `RESEND_FROM_EMAIL`: configure server-side for password recovery; the sender must be verified in Resend. Set `APP_URL` to the public HTTPS Vercel origin so reset links return to this app.

Never put `DATABASE_URL`, `JWT_SECRET`, or `GEMINI_API_KEY` in a `VITE_` variable. Build and deploy only after reviewing the exact Vercel plan and confirming it is Hobby and the Neon plan/usage is within the intended free allowance.

Password recovery sends through Resend using `RESEND_API_KEY` and `RESEND_FROM_EMAIL`; neither value is included in the frontend bundle. Configure these variables in Vercel's server-side Production and Preview settings and verify the sender address with Resend. Reset tokens are cryptographically random, expire after 30 minutes, are stored only as SHA-256 hashes, and can be used once. Password changes use bcrypt cost 12 and increment a per-user auth version so existing JWT sessions for that account are rejected. Migration `002_password_reset.sql` adds the auth-version column, reset-token table, and index; it does not drop users or modify password hashes, and backfills only the new auth-version value. The API's migration initialization applies this additive migration at runtime. Tests use an isolated `pg-mem` database; no Production migration or email delivery test has been run.

Once Vercel supplies the HTTPS hostname, put that origin into `.env` as `RAKSHA_API_BASE_URL` to build Android:

```sh
npm run android:sync
npx cap open android
```

The `androidScheme: "https"` configuration preserves Capacitor's `https://localhost` origin. The APK loads its packaged site and sends API requests to the configured HTTPS Vercel origin. No `server.url` or backend secret is packaged.

## Existing SQLite data

The inspected workspace had no SQLite database or backups, so there were no local user rows to export. The schema migration is in `server/database/migrations/001_initial.sql`. If a SQLite database is later found, stop writes and make a verified `better-sqlite3` online backup before migration; preserve IDs, hashes, and relationships during import. Do not point the new app at an old SQLite file.

## Checks

```sh
npm run lint
npm run build
npm test
```

API tests use `pg-mem`, a PostgreSQL-compatible in-memory test database. Passing these tests does not by itself verify the live Neon database. Before calling the production setup verified, run the API checks against the actual Neon project and call `GET /api/health` on the public Vercel deployment. Those live checks require the Neon connection string and a deployed URL.
