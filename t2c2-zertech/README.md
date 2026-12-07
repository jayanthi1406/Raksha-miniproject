# RAKSHA

RAKSHA is a college mini-project containing the existing mobile-first website, an Express API, a persistent SQLite database, and a Capacitor Android wrapper. The website and Android app use the same Express API and database. The original Kotlin Android source remains preserved under `app/src/main/java` and is not a second UI.

## Architecture

```mermaid
flowchart LR
  Browser[Existing website<br/>index.html and Vite] -->|Bearer token, JSON| API[Express API<br/>server.ts]
  API --> DB[(SQLite database)]
  API -->|server-side key| Gemini[Gemini API]
  Capacitor[Capacitor Android app] -. same /api contract .-> API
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

Production website build and start:

```sh
npm run build
NODE_ENV=production npm run start
```

On PowerShell, set production mode for the current shell with `$env:NODE_ENV = 'production'` before `npm run start`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | No | HTTP listening port; Render supplies this automatically, otherwise defaults to 3000. |
| `DB_PATH` | No | SQLite file path; defaults to `./data/raksha.sqlite`. |
| `DB_BACKUP_PATH` | No | Default destination for the backup command. |
| `JWT_SECRET` | Yes in production | Secret of at least 32 characters used to sign one-hour tokens. |
| `GEMINI_API_KEY` | No | Server-only Gemini credential. |
| `APP_URL` | No | Additional website origin allowed by CORS. Same-origin website/API traffic is allowed automatically. |
| `CORS_ORIGINS` | No | Comma-separated extra browser origins. Capacitor's `https://localhost` origin is already allowed. |
| `RAKSHA_API_BASE_URL` | Android build only | Deployed HTTPS API origin embedded in Android assets; not a server secret or required for the Render service. |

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

## Website and Android app

The existing website layout and map/routes/dashboard remain in `index.html`. A small sign-in/register overlay was added in the current design style because the website had no authentication interface. Contacts and alert history come from the API. Fraud scans use the API analyzer when available; if the API is unavailable, the existing local rules still display a result and the UI reports that the scan was not saved.

Browser requests use relative `/api` paths. Capacitor packages the same `dist` website; the Android build injects `RAKSHA_API_BASE_URL` into the page so authenticated requests go to the deployed HTTPS API. The API already permits Capacitor's local HTTPS origin. No Gemini or other backend secret is included in the app. The Kotlin source under `app/src/main/java` is preserved unchanged.

### Android setup and build

Install Android Studio with Android SDK Platform 36 and SDK tools, then copy `.env.example` to `.env` and set `RAKSHA_API_BASE_URL` to the deployed HTTPS API origin. The server must be reachable over HTTPS and use persistent storage for `DB_PATH` so website and Android accounts share the same database.

```sh
npm ci
npm run android:sync
npx cap open android
```

In Android Studio, build the debug APK, or run `.\gradlew.bat assembleDebug` from the `android` directory on Windows. The APK is written under `android/app/build/outputs/apk/debug/`. Re-run `npm run android:sync` after changing the website bundle. Do not set a `server.url`: the app should load its packaged website and call the configured HTTPS API.

## Tests and checks

```sh
npm run lint
npm run build
npm test
npm audit
```

Tests create and delete only a uniquely named temporary database under the operating system temp directory. They do not read or mutate the development database.

## Backups

Create a consistent SQLite backup while the application may be running:

```sh
npm run db:backup -- ./backups/raksha-2026-12-07.sqlite
```

The backup uses SQLite’s online backup API. Restore by stopping the service, placing the verified backup at the configured `DB_PATH`, then starting the service. Keep backups encrypted and access-controlled because they include account and contact data.

On the Render shell, make a timestamped backup with:

```sh
npm run db:backup -- "/var/data/backups/raksha-$(date +%F-%H%M%S).sqlite"
```

To restore, stop the service first. Remove stale SQLite sidecars, copy the verified backup over the configured database path, then restart:

```sh
rm -f /var/data/raksha.sqlite-wal /var/data/raksha.sqlite-shm
cp /var/data/backups/raksha-YYYY-MM-DD-HHMMSS.sqlite /var/data/raksha.sqlite
```

Replace the example filename with the verified backup. Keep a copy outside the Render disk as well; a backup on the same disk does not protect against loss of that disk. The Express server only serves files from `dist`, so `/var/data` and its backups are not public web files. To download an off-disk copy, use Render's SFTP transfer with the actual service and region values shown in your dashboard:

```sh
scp -s <service>@ssh.<region>.render.com:/var/data/backups/raksha-YYYY-MM-DD-HHMMSS.sqlite .
```

## Render deployment

The repository-root `render.yaml` defines one Node web service rooted at `t2c2-zertech`. It builds with `npm ci --include=dev && npm run build`, starts with `npm run start`, and checks `/api/health`. Dev dependencies are included because the existing start command runs TypeScript through `tsx`. `PORT` is supplied by Render and the server binds to `0.0.0.0`.

The Blueprint attaches a 1 GB persistent disk at `/var/data` and sets `DB_PATH=/var/data/raksha.sqlite`. SQLite's database, WAL, and SHM files are created together under that mount. The server runs the existing versioned migration on startup; it does not reset records. No build or pre-deploy command touches the database. The generated `JWT_SECRET` stays in Render's environment settings. Add `GEMINI_API_KEY` there only if chat is enabled. Set `APP_URL` or `CORS_ORIGINS` only when allowing additional website origins; the one-service same-origin website/API and Capacitor's HTTPS origin are already allowed.

Persistent disks require a paid Render web service, are not available on Free web services, and support only one service instance. This project keeps a single instance to avoid SQLite write-sharing problems. Automatic deploys are disabled in the Blueprint so a Git push does not deploy until you manually trigger it.

### Deploy from GitHub

1. Push this repository and the `render.yaml` change to GitHub yourself; do not include `.env`, SQLite files, or backups.
2. In Render, create a Blueprint from the repository root. Review the `raksha` service, its Singapore region, paid plan, and `/var/data` disk before applying it.
3. Confirm Render generated `JWT_SECRET`. Add optional `GEMINI_API_KEY` and any extra `APP_URL`/`CORS_ORIGINS` values in the service's Environment page if needed.
4. Manually deploy the service. Render provides its HTTPS hostname after service creation; no hostname is hardcoded in this repository.
5. Check `https://<your-render-host>/api/health`. A healthy response reports `status: "ok"` and `database: "ok"`. Then open the same host in a browser and exercise sign-in and contacts.

After the Render hostname is known, set `RAKSHA_API_BASE_URL` in the local `.env` to that HTTPS origin, then run:

```sh
npm run android:sync
npx cap open android
```

Build the debug APK in Android Studio or run `android/gradlew.bat assembleDebug` on Windows. The APK uses the same Express service and SQLite database as the website. Deployment and live website/Android data-sharing have not been performed by this project.
