# RAKSHA

RAKSHA is a college project with a Vite website, an Express API, a Supabase PostgreSQL database, and a Capacitor Android wrapper. The website and Android app use the same API and database. The original Kotlin app source remains in `app/src/main/java`.

## Architecture

```mermaid
flowchart LR
  Web[Vite static website] -->|same-origin /api| API[Express Vercel Function]
  Android[Capacitor Android app] -->|HTTPS /api| API
  API -->|session pooler| DB[(Supabase PostgreSQL)]
  API -. optional server-only key .-> Gemini[Gemini API]
```

The code targets Vercel Hobby and Supabase Free. Do not select a paid plan, enable paid usage, or add billing details. There is no Cloudflare deployment configuration. The old paid Render configuration was removed so it cannot be selected accidentally.

Fraud detection is rule-based. The full SMS, URL, or caller input is analyzed in memory and is not saved; only the summary is recorded. Gemini chat is optional and requires a server-side `GEMINI_API_KEY` only when enabled.

## Run locally

Install Node.js 24 and the dependencies:

```sh
npm ci
```

Create a Supabase Free project, copy its shared **Session pooler** connection string from **Connect**, and place it in `.env` as `DATABASE_URL`. Use the exact pooler username (`postgres.<PROJECT_REF>`) and percent-encode reserved characters in the password. The expected URL shape is `postgresql://postgres.<PROJECT_REF>:<URL_ENCODED_PASSWORD>@<REGION>.pooler.supabase.com:5432/postgres?sslmode=require`. In **Database Settings → SSL Configuration**, download the database root certificate and set its PEM contents as `SUPABASE_DB_CA_CERT` (required in production, also use locally to verify TLS). Set `JWT_SECRET` to a random value at least 32 characters long.

```sh
npm run dev
```

The API initializes the versioned PostgreSQL schema at startup. The schema preserves the SQLite tables, relationships, checks, indexes, cascading foreign keys, and existing password hash format. Bcrypt cost remains 12; JWT issuer and one-hour expiry are unchanged.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | Supabase Session Pooler URL on port 5432, using `postgres.<PROJECT_REF>` and SSL. Keep it server-side. |
| `SUPABASE_DB_CA_CERT` | Yes in production | PEM contents of the Supabase database root certificate. Enables encrypted TLS with certificate-chain and hostname verification. |
| `JWT_SECRET` | Yes in production | Random secret of at least 32 characters for existing one-hour JWTs. |
| `PG_POOL_MAX` | No | Per-function connection cap; defaults to 1 for serverless. |
| `PORT` | No | Local Express port; defaults to 3000. |
| `GEMINI_API_KEY` | No | Optional server-only Gemini chat key. |
| `APP_URL` | No | Additional browser origin allowed by CORS. |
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

The Vercel project root must be `t2c2-zertech`. `vercel.json` builds Vite to static `dist` assets and routes `/api/*` to the Express serverless function. Express does not serve the static files in production. Both services should use free plans only.

Create the Supabase Free project first, then create the Vercel Hobby project from the repository and set the project root. In Vercel Production and Preview environment variables, set:

- `DATABASE_URL`: Supabase shared Session pooler URL from **Connect**; preserve the complete `postgres.<PROJECT_REF>` username, URL-encode password characters as needed, and keep the value private.
- `SUPABASE_DB_CA_CERT`: PEM contents of the database root certificate downloaded from **Database Settings → SSL Configuration**. Keep this server-side. The connection retains certificate-chain and hostname verification; the code removes SSL query options from `DATABASE_URL` because `pg` otherwise replaces the explicit TLS configuration parsed from its URL.
- `JWT_SECRET`: a newly generated random secret with at least 32 characters.
- `PG_POOL_MAX`: `1` (optional; this is already the default).
- `GEMINI_API_KEY`: optional; omit to leave chat disabled.

Build and deploy only after reviewing the exact Vercel plan and confirming it is Hobby. The database stays on Supabase Free. Do not enable paid usage or billing. Once Vercel supplies the HTTPS hostname, put that origin into `.env` as `RAKSHA_API_BASE_URL` to build Android:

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

API tests use `pg-mem`, a PostgreSQL-compatible in-memory test database. Before calling the production setup verified, run the same API checks against the actual Supabase project and call `GET /api/health` on the public Vercel deployment. Those live checks require project credentials and a deployed URL.
