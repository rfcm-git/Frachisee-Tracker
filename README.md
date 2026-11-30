# Franchisee Tracker

3PD Helpdesk Franchisee Tracker: a React + Vite frontend and a Node (Express) backend API. Data lives in Supabase; only the backend talks to it.

```text
Browser (frontend, React)  ──HTTP /api──▶  backend (Express)  ──▶  Supabase (Postgres)
```

## Project structure

```text
package.json          workspace root: one install and one lockfile for both apps, scripts to run them together
vercel.json, api/     Vercel hosting: builds the frontend, runs the backend as a function at /api
frontend/             React + Vite app (UI, business rules, reports, 3D intro)
  src/                app code (see "How the frontend code is organized" below)
  public/, scripts/   intro models and fonts, and the script that builds them
  docs/INTRO.md       the 3D intro
  .env.example        frontend settings (backend address)
backend/              Express API in front of Supabase
  src/server.js       starts the API locally or on a Node host (reads backend/.env)
  src/main.js         builds the API from the environment (used by server.js and api/index.js)
  src/app.js          the Express app: CORS, JSON, routes, error responses
  src/routes/         tables.js (row access), settings.js (app_settings), auth.js (admin password)
  src/ai/             AI access: API keys, the AI's tools, argument checks, change log and undo
  src/db.js           Supabase queries (paged reads, team-safe updates, next free ids…)
  src/tables.js       the tables the API may touch
  test/               API tests (fake database, no network)
  .env.example        backend settings (Supabase, admin password, CORS)
```

## Setup

Needs Node.js 22.9 or newer. From the project folder:

```powershell
npm.cmd install                                   # installs frontend and backend dependencies
Copy-Item backend\.env.example backend\.env       # then fill in the values
Copy-Item frontend\.env.example frontend\.env
```

Using `npm.cmd` in PowerShell avoids the `npm.ps1` execution-policy error without changing your system's script policy.

### Environment variables

`backend/.env` (never committed):

| Variable | What it is |
| --- | --- |
| `PORT` | Port the API listens on (default `4000`). |
| `SUPABASE_URL` | The Supabase project URL. |
| `SUPABASE_SECRET_KEY` | The project's secret key. Only the API holds it; the database is closed to the public key (see Sign-in setup). |
| `AUTH_SECRET` | Long random text (32+ characters) that signs login sessions. Changing it signs everyone out. |
| `SESSION_HOURS` | How long a login lasts (default `12`). |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | First admin: while no accounts exist, signing in with these creates the admin account. After that they are not used. |
| `CORS_ORIGINS` | Comma-separated frontend addresses allowed to call the API (default `http://localhost:5173`). |
| `JSON_LIMIT` | Largest request body (default `25mb`; imports and restores send many rows). |
| `TRUST_PROXY` | Only when the API runs behind your own reverse proxy (not needed on Vercel, which is detected): `1` for one proxy. Without a proxy leave it unset, so visitors can't fake their address to dodge the login lockout. |
| `AI_ACCESS` | `off` stops every AI key at once (emergency switch). Default `on`. |
| `AI_ALLOW_HTTP` | `true` lets AI keys work over plain http (trusted local network only). Default: https only, except from the same computer. |

`frontend/.env`:

| Variable | What it is |
| --- | --- |
| `VITE_API_BASE_URL` | Address of the backend, e.g. `http://localhost:4000`. Leave empty when the API is served from the same address as the app under `/api`. Read at build time. |

## Run locally

```powershell
npm.cmd run dev            # backend (port 4000) and frontend (port 5173) together
npm.cmd run dev:backend    # backend only, restarts on changes
npm.cmd run dev:frontend   # frontend only
npm.cmd run start:backend  # backend without watching (production style)
npm.cmd run build          # frontend production bundle in frontend/dist/
npm.cmd run lint           # ESLint for both
npm.cmd test               # backend API tests
```

Open <http://localhost:5173>. Check the backend with <http://localhost:4000/api/health> (`{"ok":true,"database":true}` when Supabase is reachable).

All libraries (Lucide icons, Excel and PDF export, Supabase on the backend) come from npm. Only the Inter font loads from Google Fonts. The Excel and PDF libraries download on first use.

## Sign-in

Everyone signs in with a username and password. The sign-in window appears inside the 3D intro (the intro waits for it), or as a full page when the intro doesn't play. A login lasts 12 hours; **Log out** is next to your name at the bottom of the menu.

- **Admins** manage accounts (menu → **Accounts**: add, edit, reset password, turn off, delete), delete franchisees, delete records in imports, and restore backups.
- **Users** can do everything else.
- Turning an account off, or giving it a new password, signs it out everywhere at once.
- Passwords are stored only as scrypt hashes. Forgotten passwords are reset by an admin.

### Sign-in setup (once)

1. In Supabase → SQL Editor, run [backend/sql/01-accounts.sql](backend/sql/01-accounts.sql) (creates the accounts table).
2. Set `SUPABASE_SECRET_KEY`, `AUTH_SECRET` and `ADMIN_PASSWORD` (backend/.env locally; Vercel → Environment Variables for Production and Preview).
3. Sign in as `admin` with `ADMIN_PASSWORD`: that creates the first admin account. Add everyone else under **Accounts**.
4. Once the live site runs this version, run [backend/sql/02-lock-database.sql](backend/sql/02-lock-database.sql) so the database only accepts the backend (the public key stops working, so the login can't be bypassed).

## Backend API

All responses are JSON. Errors are `{ "error": { "message", "code", "details", "hint" } }`, keeping Supabase's error codes so the app's messages (duplicate store number, missing migration, and so on) still apply. Only the app's tables are allowed: `franchisees`, `stores`, `staff`, `issues`, `onboarding`, `call_logs`, `walmart`, `coverage_snapshots`, `app_settings`.

| Method and path | Does |
| --- | --- |
| `GET /api/health` | API up and database reachable (no sign-in needed) |
| `POST /api/auth/login` `{ username, password }` · `POST /api/auth/logout` · `GET /api/auth/me` | Sign in (sets the session cookie), sign out, who is signed in |
| `GET/POST /api/accounts` · `PATCH/DELETE /api/accounts/:id` | Admins: list, add, edit, delete accounts |
| `GET /api/settings/:key` · `PUT /api/settings/:key` `{ value }` | Shared settings (email templates, links, reminders) |
| `GET /api/tables/:table` | Every row |
| `GET /api/tables/:table/rows/:id` | One row (`{ row: null }` when gone) |
| `GET /api/tables/:table/columns/:column` | Whether a column exists (older databases) |
| `POST /api/tables/:table/rows` `{ rows }` | Insert |
| `POST /api/tables/:table/rows/next-ids` `{ rows, select }` | Insert with the next free numeric ids |
| `PUT /api/tables/:table/rows` `{ rows, onConflict }` | Insert or overwrite |
| `PATCH /api/tables/:table/rows/:id` `{ patch, updated_at }` | Team-safe update; 409 when someone saved first |
| `PATCH /api/tables/:table/rows` `{ column, value, patch }` | Update every matching row |
| `GET /api/changes?after=<id>` | AI changes after a change id (live refresh); without `after`, just the newest id |
| `GET/POST /api/ai-access/keys` · `PATCH/DELETE /api/ai-access/keys/:id` | Admins: list, make, change, delete AI keys |
| `GET /api/ai-access/activity` · `POST /api/ai-access/activity/:id/undo` | Admins: AI changes, and undo one |
| `POST /api/mcp` · `/api/ai/v1/...` | AI connections (API key, see AI access) |
| `DELETE /api/tables/:table/rows` `{ column, value }` or `{ column, values }` | Delete matching rows |
| `POST /api/tables/:table/updated-at` `{ ids }` | Current `updated_at` of several rows |

Every endpoint except health and sign-in needs a signed-in account (401 otherwise). Deleting franchisees and restoring backups (`PUT …/rows`) need an admin (403).

## AI access (Claude and local AI)

Claude or a local AI can read and update the tracker through its own connection, with a key an admin makes.

**Setup (once):** in Supabase → SQL Editor, run [backend/sql/03-ai-access.sql](backend/sql/03-ai-access.sql). Then sign in as an admin and open **Settings → AI access → New key**.

**Keys.** Each AI gets its own key with one of three levels: *Read only*, *Read, add and edit*, or *Full (also delete)*. A key is shown once; the database keeps only its SHA-256 fingerprint. Keys can expire, and turning one off or deleting it stops that AI at once. A key also stops when the admin who made it is turned off, deleted or made a user. `AI_ACCESS=off` stops all keys.

**Connecting.** The key screen shows ready-to-copy steps:

| Client | Address | How |
| --- | --- | --- |
| Claude Code | `https://<site>/api/mcp` | `claude mcp add --transport http franchisee-tracker https://<site>/api/mcp --header "Authorization: Bearer <key>"` |
| Claude Desktop | `https://<site>/api/mcp` | `mcp-remote` in `claude_desktop_config.json` (the screen shows the exact JSON) |
| Local AI (Open WebUI, other OpenAPI tool apps) | `https://<site>/api/ai/v1` | Tool server with Bearer key; the spec is at `/api/ai/v1/openapi.json` |
| Local AI with MCP support | `https://<site>/api/mcp` | MCP over HTTP with header `Authorization: Bearer <key>` |

**Tools** (the same over MCP and REST, `POST /api/ai/v1/tools/<name>`): `describe_data`, `query_records`, `get_record` (read); `add_records`, `update_record`, `log_issue`, `update_issue`, `create_onboarding`, `update_onboarding`, `add_walmart`, `update_walmart`, `set_store_platform`, `add_store_note` (add and edit); `delete_records` (full).

**Safety rules built in:**

- Only the business tables are reachable: never accounts, keys, the change log or settings. Coverage snapshots are read only.
- Statuses, stages, history, store platforms and store notes change only through the actions, which follow the website's rules (issue history steps; onboarding and Walmart keep the store's platform status in step).
- Changes are team-safe: a record changed by someone since the AI read it is refused (409).
- Limits: 1,000 rows per read, 50 rows per add, 25 per delete, 1 MB per request, 240 requests a minute per key. 20 wrong keys from one address lock it out for 10 minutes.
- Script-like text (`<script>`, `onerror=`, `javascript:` …) is refused; the website also cleans text before showing it.
- Browsers on other websites can't call the AI endpoints, and keys are refused over plain http.

**Live updates and undo.** Every AI change is logged with the records before and after (`api_changes`). Open websites check every 5 seconds (while the tab is visible), refresh the changed records and show a bell notification. **Settings → AI access → Activity & undo** lists the changes; Undo puts the records back, unless someone changed them again since.

## 3D intro

When the tracker opens, a 3D animation is its loading screen: a street scene that ends on a two-storey Subway store with red awnings and glass windows showing the inside and **3PD HELPDESK / MGBD** on its roof sign. It is also the background of the sign-in window. The tracker opens once its data has loaded (after the 4-second animation, or straight after signing in). `Esc` skips it once signed in, and **Settings → Intro** turns it off. It plays once per browser tab session, and **Settings → Play intro** replays it. Add `?intro=1` to the address to force it to play, or `?intro=0` to turn it off. `npm.cmd run intro:assets -w frontend` rebuilds its models and font. See [frontend/docs/INTRO.md](frontend/docs/INTRO.md) for settings, replacing the models, and accessibility.

## Database updates

Some tabs need a table that older databases don't have yet. Run the matching script once in Supabase (SQL Editor → New query → paste → Run). Each script can safely be run again.

- `migrate-coverage-snapshots.sql` — daily delivery-app coverage snapshots for the Dashboard trends. Until it is run, the coverage card shows today's number without a trend.
- `migrate-walmart.sql` — Walmart tab (Walmart Marketplace onboarding: Awaiting App → Payment Setup → Account Created, plus Exempted). Until it is run, the Walmart tab shows a reminder and other tabs work as before.
- `migrate-onboarding-statuses.sql` — one set of statuses for onboarding and Delivery Platforms (Not enrolled · Work in Progress · Onboarded · Exempted), a one-time sync of the two, and Walmart as an onboarding platform. Until it is run, the app shows the new statuses but saving an onboarding status asks you to run it.

## Deploy (Vercel)

One Vercel project serves both parts from the repository root: the website from `frontend/dist`, and the backend API as a serverless function at `/api` on the same address (`api/index.js` → `backend/`). `vercel.json` holds the build settings, so the project's Root Directory must stay empty (the repository root).

Set these in Vercel → Project → Settings → Environment Variables:

| Variable | Value |
| --- | --- |
| `SUPABASE_URL` | Supabase → Project Settings → Data API → Project URL |
| `SUPABASE_SECRET_KEY` | Supabase → Project Settings → API Keys → Secret key |
| `AUTH_SECRET` | Long random text (32+ characters) |
| `ADMIN_PASSWORD` | First admin's password (see Sign-in setup) |

Leave `VITE_API_BASE_URL` unset on Vercel: the website then calls `/api` on its own address, so no CORS setup is needed. After changing a variable, redeploy.

Vercel limits a request to about 4.5 MB; imports and restores already send rows in chunks well under that.

To host the backend somewhere else instead: run `npm install` then `npm run start -w backend` on any Node host with the variables from `backend/.env.example`, set `CORS_ORIGINS` to the website's address, and build the frontend with `VITE_API_BASE_URL` set to the backend's address.

## How the frontend code is organized

Paths below are inside `frontend/`.

```text
src/
  main.jsx, App.jsx        entry point; App starts the connection, idle refresh and session restore
  config/constants.js      platforms, statuses, page sizes, storage keys, titles
  lib/                     framework-free helpers: formatting, rich text, date periods, storage, errors, Excel loader
  domain/                  business rules on plain data (no React):
    context.js             builds the indexed "data context" (lookups by id / store number, search text, open counts)
    records.js             reading row fields (contacts, platforms, store status, roles…)
    search.js              tab searches (Franchisees / All Stores: own details only; other tabs: #store, @franchisee) and ranking
    issues.js, onboarding.js, calls.js, staff.js
  services/api.js          calls to the backend API (same function names and results as the old direct Supabase access)
  state/                   app state (zustand stores) and actions
    dataStore.js           loaded tables, connection status; useDataContext()
    uiStore.js             tab, search, filters, paging, layout preferences, session save/restore
    dialogStore.js         stack of open dialogs; dialogs.js has a named opener for each dialog
    appActions.js          connect, load, disconnect, backup / restore
    feedback.js, toastStore.js
  reports/                 report engine shared by every report
    reportEngine.js        report state, filtering, summary/group sheets, download
    workbook.js, pdf.js    the report is built once as a plain workbook, then written as .xlsx or .pdf
    definitions/           one file per report type (concerns, onboarding, calls, activity, stores, franchisees, FBC/OM)
    catalog.js             report types and quick reports
  components/
    layout/                app shell, sidebar, top bar, toolbar, workspace
    ui/                    Modal, Icon (+ iconRegistry), Pagination, FilterMenu, RichTextEditor, StorePicker, badges…
    charts/                bars, donut, weekly columns, KPI cards
    dialogs/               DialogHost (renders the dialog stack) and confirm / password / conflict dialogs
  features/                one folder per screen, each with its view, dialogs, selectors (pure) and actions (saves)
    dashboard, search, franchisees, stores, staff, issues, onboarding, ezcater, walmart, calls, reports, settings
  styles/                  stylesheets (unchanged class names)
```

### Conventions

- **Reading data.** Components call `useDataContext()` and pass the context to pure domain or selector functions. Code outside components uses `getContext()`.
- **Saving data.** Feature `*Actions.js` files call `services/api.js`, then update the store with `replaceRow`, `addRows` or `removeRows`. Saves are team-safe: `guardedUpdate` only writes when nobody changed the row first, otherwise the "Someone else changed this" dialog opens.
- **Dialogs.** Open them with the functions in `state/dialogs.js`. Each dialog reads `{ close, setBusy }` from `useDialog()`. `setBusy(true)` pauses the idle auto-refresh while a form has unsaved input.
- **Icons.** Use `<Icon name="store" />`. To add an icon, import it in `components/ui/iconRegistry.js`.
- **Browser storage keys** keep the original `ft2_*` names, so saved settings and report choices carry over.
