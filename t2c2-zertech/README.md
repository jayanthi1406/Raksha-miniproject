# RAKSHA

RAKSHA is a college mini-project containing the existing mobile-first website, an Express API, and preserved Kotlin Android source. The website uses the Express API for account authentication, contacts, alert history, and rule-based fraud scan history. Express uses a persistent SQLite database. The Android Kotlin source is not a complete Gradle project; future Capacitor packaging is documented below and is not included in this implementation.

## Architecture

```mermaid
flowchart LR
  Browser[Existing website<br/>index.html and Vite] -->|Bearer token, JSON| API[Express API<br/>server.ts]
  API --> DB[(SQLite database)]
  API -->|server-side key| Gemini[Gemini API]
  Capacitor[Future Capacitor app] -. same /api contract .-> API
```

The browser uses the same `/api` endpoints planned for a Capacitor application. Fraud detection remains a rule-based heuristic; it is not a trained ML model. Full SMS or URL input is analyzed in memory and is not written to scan history.

## Technology

- Website: existing HTML, inline JavaScript, Leaflet, Tailwind CDN.
- Server: Node.js, TypeScript, Express, Vite middleware.
- Data: SQLite through `better-sqlite3`; schema version recorded with SQLite `user_version`.
- Security: bcrypt password hashes, one-hour signed bearer JWTs, Zod input validation, Helmet headers, CORS allowlist, and rate limiting.
- Tests: Node.js built-in test runner with a temporary SQLite database.

## Database schema

```mermaid
erDiagram
  USERS ||--o{ EMERGENCY_CONTACTS : owns
  USERS ||--o{ ALERT_HISTORY : owns
  ALERT_HISTORY ||--o{ ALERT_HISTORY : follows
  USERS ||--o{ FRAUD_SCAN_HISTORY : owns
  USERS {
    text id PK
    text name
    text email UK
    text password_hash
    text created_at
  }
  EMERGENCY_CONTACTS {
    integer id PK
    text user_id FK
    text name
    text phone
    text relationship
    text created_at
    text updated_at
  }
  ALERT_HISTORY {
    integer id PK
    text user_id FK
    integer parent_alert_id FK
    text alert_type
    text status
    text message
    text created_at
  }
  FRAUD_SCAN_HISTORY {
    integer id PK
    text user_id FK
    text input_type
    text risk_level
    integer risk_score
    text result_summary
    text created_at
  }
```

`alert_history` is append-only event history: a countdown start is followed by a cancellation or a prepared phone action. No status is labelled as SMS delivered or emergency services notified. Foreign keys cascade on user deletion. Alert rows use a self-reference to group preparation/cancellation events with the originating countdown.

## Install and run

Use npm and the checked-in `package-lock.json`:

```sh
npm ci
```

Copy `.env.example` to `.env` and set a random `JWT_SECRET` of at least 32 characters. Set `DB_PATH` to a persistent writable location for your environment. `GEMINI_API_KEY` is optional; without it, `/api/chat` returns a configuration error and never exposes a key to the browser.

```sh
npm run dev
```

The default port is 3000. The database is initialized on server startup and is not erased on restart. In development only, if `JWT_SECRET` is absent, the server creates an in-memory random secret and prints a warning; sessions expire after a restart. Production startup requires a configured secret.

Production build and start:

```sh
npm run build
NODE_ENV=production npm run start
```

On PowerShell, set production mode for the current shell with `$env:NODE_ENV = 'production'` before `npm run start`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | No | HTTP listening port; defaults to 3000. |
| `DB_PATH` | No | SQLite file path; defaults to `./data/raksha.sqlite`. |
| `DB_BACKUP_PATH` | No | Default destination for the backup command. |
| `JWT_SECRET` | Yes in production | Secret of at least 32 characters used to sign one-hour tokens. |
| `GEMINI_API_KEY` | No | Server-only Gemini credential. |
| `APP_URL` | No | Deployed website origin allowed by CORS. |
| `CORS_ORIGINS` | No | Comma-separated extra allowed origins, including future Capacitor origins if needed. |

The database and SQLite WAL/SHM files are ignored by Git. Do not commit `.env`, database files, backup files, or production secrets.

## API

JSON errors use `{ "error": { "code": "...", "message": "..." } }`. Authenticated requests use `Authorization: Bearer <token>`; tokens expire after one hour. The website keeps its token in tab-scoped `sessionStorage`, never in a URL or log.

| Method and path | Authentication | Purpose |
|---|---|---|
| `GET /api/health` | No | API and database liveness response. |
| `POST /api/auth/register` | No; rate-limited | Create account and return a token. Body: `name`, `email`, `password` (8–128 characters). |
| `POST /api/auth/login` | No; rate-limited | Verify credentials and return a token. |
| `GET /api/auth/me` | Yes | Return the signed-in user’s safe profile. |
| `GET /api/contacts` | Yes | List the current user’s contacts. |
| `POST /api/contacts` | Yes | Create contact. Body: `name`, `phone`, optional `relationship`. |
| `PUT /api/contacts/:id` | Yes | Update a contact owned by the current user. |
| `DELETE /api/contacts/:id` | Yes | Delete a contact owned by the current user. |
| `POST /api/alerts` | Yes | Record `COUNTDOWN_STARTED` or a `PREPARED` action referencing the countdown. |
| `GET /api/alerts` | Yes | Return up to 100 recent alert events for the current user. |
| `POST /api/alerts/:id/cancel` | Yes | Append a cancellation event for an active countdown. |
| `POST /api/fraud/scans` | Yes; rate-limited | Analyze input and save a summary, risk score, and findings; full input is not retained. |
| `GET /api/fraud/scans` | Yes | Return up to 100 recent scan summaries for the current user. |
| `POST /api/chat` | Yes; rate-limited | Existing server-side Gemini integration. |

Private records are always queried with the authenticated user ID. Contact updates/deletes for another account return 404. Alert preparation records only that the phone dialer action was offered; it does not confirm the user placed a call.

## Website and future Android integration

The existing website layout and map/routes/dashboard remain in `index.html`. A small sign-in/register overlay was added in the current design style because the website had no authentication interface. Contacts and alert history now come from the API. Fraud scans use the API analyzer when available; if the API is unavailable, the existing local rules still display a result and the UI reports that the scan was not saved.

Website requests use relative `/api` paths by default. A future Capacitor bootstrap may set `window.RAKSHA_API_BASE_URL` to the deployed HTTPS API origin before the app script runs. Add that origin to `CORS_ORIGINS`. No Capacitor platform or Android UI was generated in this task. The Kotlin source under `app/src/main/java` was preserved unchanged.

## Tests and checks

```sh
npm run lint
npm run build
npm test
npm audit
```

Tests create and delete only a uniquely named temporary database under the operating system temp directory. They do not read or mutate the development database.

## Backups and deployment

Create a consistent SQLite backup while the application may be running:

```sh
npm run db:backup -- ./backups/raksha-2026-12-07.sqlite
```

The backup uses SQLite’s online backup API. Restore by stopping the service, placing the verified backup at the configured `DB_PATH`, then starting the service. Keep backups encrypted and access-controlled because they include account and contact data.

For deployment, mount persistent storage and set `DB_PATH` outside any ephemeral release directory. The database survives restarts/redeployments only if the host preserves that mounted volume. Configure HTTPS, `JWT_SECRET`, the Gemini key if used, and the exact website/Capacitor origins. Deployment has not been performed by this project.
