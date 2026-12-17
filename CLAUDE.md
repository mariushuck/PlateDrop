# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Further documentation

- `docs/architecture.md` — system layout, data model, every RLS policy in prose, sequence diagrams, test strategy
- `docs/admin.md` — operator runbook: granting admin rights, approvals, backup and restore, updates, troubleshooting, GDPR deletion, scheduled maintenance
- `AUDIT.md` — pre-go-live security/compliance audit (2026-08-30) with the remediation status of every finding; historical, do not rewrite
- `TODO.md` — prioritized list of what comes next
- `docs/strategy.md` — product direction (niche / B2B for private sites, decided 2026-10-06, widened 2026-10-13) and the planned extensions behind TODO P3; a decision record, not a spec
- `docs/go-to-market.md` — market entry for private sites (company car parks, residential complexes via property managers, private operators): segments, offer, phases with go/no-go, non-technical checklist

Keep them current when the behaviour they describe changes; the README deliberately stays short and links into them.

## Commands

```bash
pnpm dev              # Start development server
pnpm build            # Production build
pnpm lint             # Run Biome linter
pnpm check            # Run Biome linter + formatter check
pnpm format           # Auto-format with Biome
pnpm typecheck        # TypeScript, no emit
pnpm test             # Jest unit tests (no Docker needed)
pnpm test:watch       # Unit tests in watch mode
pnpm test:db:up       # Throwaway Postgres + Mailpit for integration tests
pnpm test:integration # Integration tests against real Postgres
pnpm test:db:down     # Tear the test containers down
pnpm smoke            # End-to-end HTTP test against a running `docker compose up`
pnpm db:migrate       # Apply db/migrations/*.sql
pnpm db:set-admin     # scripts/set-admin.mjs <email> [--revoke], needs DATABASE_ADMIN_URL
node scripts/create-org.mjs --name … --slug … --site … --admin <email>   # new organization (owner credentials)
node scripts/delete-org.mjs --slug … [--export -|<file>] [--yes]          # contract end: export + delete
pnpm db:prune         # scripts/maintenance.mjs: prune sessions, stale claims, throttle rows, old messages, sent notifications, orphaned proofs
```

Run a single test file: `pnpm exec jest __tests__/utils/plateUtils.test.ts`

Run the whole stack: `docker compose up -d` (app on :3000, Mailpit on :8025).

## What PlateDrop Is

**Shadow-Drop**: Anyone can anonymously send a message to any German license plate without an account — chosen from a fixed catalog, never free text (`src/lib/messages/catalog.json`). Only a registered, plate-verified owner can read messages sent to their plate, and gets an e-mail when one arrives. This asymmetric privacy model (public write, authenticated read) is the core design constraint — never break it.

**Organizations for private sites** (migration `0014`, see `docs/go-to-market.md`): operators (company car parks, property managers, private sites) have sites with a QR token (`/s/[token]`); members join per site and are approved by org admins. Two deliberate deviations from "anonymous write": signed-in members writing via a site are recorded as `sender_id` (name shown only if the org sets `show_sender`), and may send free text if the org allows it. Org admins manage members, plates, sites and settings but **never read members' messages** — only aggregate weekly counts. Public and org scopes never mix: a public message never reaches an org plate with the same number and vice versa.

## Architecture

**Stack**: Next.js 16 (App Router) · React 19 · TypeScript (strict) · Tailwind CSS 4 · PostgreSQL 18 via `pg` · better-auth · nodemailer · Docker Compose

**Key path alias**: `@/*` → `src/*`

**Everything runs locally.** There is no managed backend. The app talks to its own Postgres over a `pg` pool, better-auth stores users and sessions in that same database, proof photos live in a Docker volume, and mail goes out over SMTP (Mailpit in development).

### Database access

- `src/lib/db/pool.ts` — the `pg` pool (one per process, survives dev hot-reload)
- `src/lib/db/context.ts` — `withUser(userId, fn)` / `withAnon(fn)`: opens a transaction and sets the requesting user as a **transaction-local** session variable
- `src/lib/db/queries.ts` — **every** SQL statement in the application. Never query the database from anywhere else.
- `src/lib/db/types.ts` — hand-written row types matching `db/migrations/0003_app_tables.sql`

Client Components cannot reach the database. Pages that need data are Server Components; interactive parts are small Client Components underneath them.

### Authorization — two independent layers, keep both

1. **Row Level Security.** The app connects as `platedrop_app`: not an owner, no `BYPASSRLS`, minimal grants — so the policies genuinely apply. Policies read the current user via `app.current_user_id()`, which returns the transaction-local `app.user_id` set by `withUser()`. Transaction-local matters: the value dies with COMMIT/ROLLBACK and cannot leak to the next request that reuses the pooled connection.
2. **Application layer.** Every function in `queries.ts` also filters explicitly by `user_id`; the admin queries (`listPendingVerifications`, `setPlateVerification`, `canReadProof`) add `app.is_admin()` to their SQL instead. Admin Server Actions check the session's `isAdmin` before touching the database.

A vulnerability requires both layers to fail. When adding a query, add both.

The RLS invariants are covered by `__tests__/integration/rls.test.ts`. Changing `db/migrations/0004_policies.sql` without running that suite is not acceptable.

### Auth

- `src/lib/auth/server.ts` — better-auth instance (email/password, required email verification, password reset, email change, account deletion). A password reset revokes every session (`revokeSessionsOnPasswordReset`). `disabledPaths` blocks `/delete-user` over HTTP — better-auth would delete there without a password on a fresh session; deletion only goes through the `deleteAccount` Server Action, which passes the password to `auth.api.deleteUser`. Cookies are hardened explicitly: `useSecureCookies` when `BETTER_AUTH_URL` is https, `sameSite: "lax"` (not strict — mail links are cross-site top-level navigations), `trustedOrigins` pinned to the base URL.
- `src/lib/auth/session.ts` — `getSessionUser()`, `requireUser()`, `requireAdmin()`
- `src/lib/auth/passwordPolicy.ts` — `MIN_PASSWORD_LENGTH` (12), the single source for better-auth, Server Actions and form hints
- `src/app/api/auth/[...all]/route.ts` — better-auth endpoints; the links in verification and reset mails point here

`is_admin` is a column on the better-auth `users` table, declared `input: false` — no request payload can set it. Migration `0007` additionally withholds `UPDATE (is_admin)` from `platedrop_app`. There is no `profiles` table. Admin rights are granted only via `scripts/set-admin.mjs` with owner credentials.

**Self-service GDPR** (`/dashboard/settings`): `exportMyData` returns a JSON export (`exportUserData` in `queries.ts`); `deleteAccount` calls better-auth `deleteUser` with password confirmation. The `beforeDelete` hook removes the user's proof directory (`deleteAllProofsForUser`), the FK cascade removes sessions, accounts and plates. Messages stay — they carry no link to an account.

### Database schema

Defined as numbered SQL files in `db/migrations/`, applied by `scripts/migrate.mjs` (tracked in `schema_migrations`, each file in its own transaction). Never edit an already-applied file — add a new one.

- `0001` roles and `app.current_user_id()`
- `0002` better-auth tables (`users`, `sessions`, `accounts`, `verifications`) — generated by `scripts/generate-auth-schema.mjs`. On a better-auth upgrade run the generator against an empty database to diff, and put any schema change into a **new** migration (like `0010`). Deliberately without RLS: better-auth must create users and sessions before any user context exists.
- `0003` `verified_plates`, `messages`, `message_throttle`
- `0004` RLS policies and grants — the security model
- `0005` both rate limits
- `0006` `UNIQUE (verification_code)` on `verified_plates`
- `0007` column-scoped `UPDATE` grant on `users` — `platedrop_app` cannot write `is_admin`
- `0008` canonical plate format: converts unambiguous legacy rows, revokes verification of ambiguous ones, adds the format `CHECK`
- `0009` read window: `app.message_read_since()` and the rewritten `messages_select_if_verified_owner` policy
- `0010` drops `accounts.issuer` and its unique index (better-auth 1.7.3+ no longer writes it)
- `0011` claim competition: partial unique indexes instead of `UNIQUE (plate_number)`, statuses `expired`/`superseded`, `is_verified` coupled to the status, column-scoped `UPDATE` grant
- `0012` receiver controls: `app.can_read_message()` (the single read condition), `messages.hidden_at`, `message_reports`, admins read/delete only reported messages, `verified_plates.paused_until` via `app.set_plate_pause()`
- `0013` message types and notifications: `messages.message_type` (catalog `CHECK`), no anonymous free text, column-scoped `INSERT`, `read_at`, `notification_settings`, `notification_outbox` + `AFTER INSERT` trigger, `app.outbox_lag_seconds()`
- `0014` organizations: `organizations`, `org_sites`, `org_admins`, `site_members`, `org_plate_allowlist`; `org_id` on plates and messages, `site_id`/`sender_id` on messages; scope-aware `app.can_read_message(plate, created_at, org_id, site_id)`; tenant policies; offboarding and allowlist triggers; `app.org_weekly_stats()`; `users.name` no longer holds the e-mail
- `0015` several reasons per message: `messages.message_types text[]` (was `message_type`, existing rows converted; column grants kept), `messages_types_check` (non-empty subset of the catalog), same on `notification_outbox`, bundling rule "all reasons already notified"

### Storage

Proof photos go to `PROOFS_DIR` under `<userId>/<plateId>-<timestamp>.<ext>`, handled by `src/lib/storage/proofs.ts`. The path is validated against a strict pattern before any filesystem access. The extension comes from the file's magic bytes (`sniffImageType`: JPEG, PNG, WebP, HEIC) — never from the submitted filename or the client-supplied content type. `uploadProof` checks plate ownership (`plateBelongsToUser`) **before** writing anything, and removes the replaced photo after a successful update.

**Plate verification flow**: User claims plate → system generates verification code (format `XX-XXXX`, `src/lib/utils/verificationCode.ts`: `crypto.randomInt`, alphabet without 0/O/1/I, retried on a unique-constraint collision) → user writes code on paper, places behind windshield, photos it → user uploads photo → admin reviews it in `/admin` and approves/rejects. A rejected plate can be resubmitted; a new photo puts it back to `pending`. Only `is_verified = true` plates unlock message reading.

**Claim competition** (migration `0011`): only the *approved* claim of a plate is unique (`verified_plates_one_approved`); several users may hold open claims on the same plate, so a squatter cannot lock out the real owner and a claim no longer reveals that the plate is registered. A user holds at most 3 `pending` claims (`MAX_OPEN_CLAIMS`). Approving runs in one transaction in `setPlateVerification`: the previous approved holder becomes `superseded` (and gets a mail), other pending claims become `rejected`. Statuses: `pending`, `approved`, `rejected`, `expired` (no photo after 7 days, `scripts/prune-claims.mjs`), `superseded`. A `CHECK` ties `is_verified` to `verification_status = 'approved'`, so a superseded or expired holder loses read access independent of the query layer. `platedrop_app` may only `UPDATE (proof_image_url, verification_status, is_verified)` on `verified_plates` — never `plate_number` or `user_id`. Owners can remove their own plates (`removePlate`).

### Mutations and routes

**Server Actions are the exclusive mechanism for mutations** (message submission, plate claims, admin approvals, all auth forms). Do not add API routes for writes.

Exactly three route handlers exist, and all are deliberate exceptions:

- `src/app/api/auth/[...all]/route.ts` — required by better-auth; the links in its e-mails have to hit a URL.
- `src/app/api/proofs/[...path]/route.ts` — **GET only, mutates nothing**. An `<img>` tag needs a URL, not a Server Action. It re-checks session and authorization on every single request, which replaced Supabase's pre-issued signed URLs: access ends the moment a plate is rejected or deleted, rather than when a signature expires.
- `src/app/api/health/route.ts` — **GET only, mutates nothing**. A container healthcheck / uptime monitor needs a URL. Runs `SELECT 1`, returns 200/503.

**German plate normalization**: All plates go through `parsePlate` in `src/lib/utils/plateUtils.ts` before any DB query or insert. The stored form keeps separators — `DISTRICT-LETTERS-NUMBER[E|H]`, e.g. `KA-AB-1234` — because without the district/letters boundary `K-AB 1234` (Köln) and `KA-B 1234` (Karlsruhe) collapse into one value and the verified owner of one would read the other's messages. The district must be an official code from `src/lib/utils/districts.json` (current and expiring codes, FZV Anlage 1; source and date in `plateUtils.ts`) — otherwise `unknown-district`. Input without the boundary is split along that list (`KAAB1234` → `KA-AB-1234`, since `KAA` doesn't exist); only genuine collisions stay `ambiguous` and carry `candidates` (`KAB1234` → Köln `K-AB` / Karlsruhe `KA-B`), which the forms offer as a choice (`PlateChoice`). The forms format as you type through `usePlateInput` (only on insertion at the end of the field). Examples in the UI use `EXAMPLE_PLATE` (`XX-AB-123`, not a district code) — never a plate that could exist. There is no lookup of real registrations; the vehicle register is closed to the public. Districts may contain umlauts; the number has no leading zero. Migration `0008` enforces the same pattern as a `CHECK` on `verified_plates` and `messages` (`NOT VALID`: pre-0008 compact rows stay, see `docs/admin.md` A3). Write and read paths must use it identically or the join in `listMessagesForUser` stops matching.

**Receiver controls** (migration `0012`): the recipient can hide a message (`UPDATE (hidden_at)` is the only column grant on `messages`) or report it (`message_reports`, reason from `src/lib/messages/reportReasons.ts`). Admins see and may delete **only reported** messages — every other message stays invisible to them. `paused_until` is set exclusively through the `SECURITY DEFINER` function `app.set_plate_pause()`: an UPDATE policy on approved plates would let the owner point `proof_image_url` at someone else's photo. The read condition lives in one SQL function, `app.can_read_message(plate, created_at)`, used by the SELECT and UPDATE policies and the report policy — change it there, not in a policy. `MESSAGE_RETENTION_DAYS` is mandatory; `prune-messages.mjs` fails without it.

**Message types and notifications** (migrations `0013`, `0015`): `src/lib/messages/catalog.json` is the single source for message codes, categories, texts, icons and urgency — the app reads it, `scripts/notifier.mjs` reads it, and `messages_types_check` in `0015` lists the same codes in the same order (a unit test compares them; `MessageTypeIcon` maps the icon names). A new code needs a new migration replacing that `CHECK`; never remove a code, old messages keep it. A message carries **several** reasons as `message_types text[]` — one row, one mail, one count in both rate limits; forms send them as repeated `messageTypes` fields and the actions go through `parseMessageTypes` (deduped, any unknown code rejects the whole message). Entries of one category stay contiguous in the catalog (`MESSAGE_CATEGORIES`). Anonymous inserts carry `message_types` only; the policy rejects `message_text`, and the column grant keeps `created_at`/`hidden_at`/`read_at` out of reach. Mail is **never** sent from a Server Action — response time would reveal whether a plate is registered. An `AFTER INSERT` trigger writes `notification_outbox` rows only for approved, unpaused holders with e-mail on (suppressed only if the same holder was notified about **all** of the message's reasons for that plate within 15 minutes); the `notifier` service sends them with `FOR UPDATE SKIP LOCKED`, quiet hours (Europe/Berlin; a message with any urgent reason ignores them) and backoff. `/api/health` reports `outboxLagSeconds` but stays `ok`. Web Push is not built yet.

**Tenant separation** (migration `0014`): the read condition is `app.can_read_message(plate, created_at, org_id, site_id)` — same plate, read window, `vp.org_id IS NOT DISTINCT FROM m.org_id`, and for site messages an **active** membership at that site. `queries.ts` mirrors it in `RECIPIENT_MATCH`; the outbox trigger uses the same rule. Change all three together, and add a case to the "Mandantentrennung" group in `rls.test.ts`. Org-admin authorization goes through `app.is_org_admin()` / `app.site_org()` (`SECURITY DEFINER`); every org query filters on it explicitly as the second layer. `platedrop_app` cannot `SELECT messages.sender_id` — use `app.message_sender_name()`; never select `*` from `messages`. Site tokens come from `src/lib/tags/token.ts` (128-bit base64url). After sign-in, `?next=` only accepts `/s/<token>` (`safeNextPath`). The site notice is a printable page with a server-side QR SVG (`qrcode`), not a route handler. Organizations are created and deleted only by script (owner credentials) — there is no self-service.

**Read window**: an owner reads messages from 30 days before their claim (`verified_plates.created_at`) onwards, never older ones — plates get reassigned. The boundary lives in one SQL function, `app.message_read_since()` (migration `0009`), used by the `messages` SELECT policy and by `listMessagesForUser` / `exportUserData`.

**Rate limiting**: per sender via a salted, daily-rotating SHA-256 hash of the IP (`check_message_rate`, 10/minute) and per plate via a DB trigger (`enforce_message_rate_limit`, 20/hour). The raw IP is never stored. The client IP is read from `X-Forwarded-For` at position `length - TRUSTED_PROXY_HOPS` (default 1 = the Caddy proxy), never the client-controlled first entry; `TRUSTED_PROXY_HOPS=0` disables header trust.

**Forms** use React 19's `useActionState` wired to Server Actions.

### Configuration, logging, headers

- `src/lib/env.ts` — `requireEnv(name)`: fail fast on a missing or empty variable. Use it for anything a security or privacy guarantee depends on (`BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `RATE_LIMIT_SALT`) — never fall back to `""`.
- `src/lib/logger.ts` — `logger.info/warn/error`; JSON lines in production, readable in dev. Use it instead of `console.*` so error aggregation can be attached in one place.
- `next.config.ts` — app-wide security headers (CSP without nonce, so `'unsafe-inline'` remains for scripts/styles; `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS in production). `Caddyfile` sets HSTS at the edge as well.

## Docker

- `docker-compose.yml` — base: `db`, one-shot `migrate`, `web`, `notifier`, optional `proxy` (profile `proxy`)
- `docker-compose.override.yml` — development, loaded automatically: hot reload plus Mailpit
- `docker-compose.prod.yml` — production: standalone build, database not exposed, plus the one-shot `backup` service (profile `backup`, runs `scripts/backup.sh`)
- `docker-compose.test.yml` — throwaway Postgres and Mailpit for the integration tests

`web`, `migrate` and `notifier` share one image (the `runner` stage); the standalone output already contains `pg`, the Dockerfile adds `nodemailer` and the message catalog for the notifier. The builder stage runs `pnpm build` with placeholder values for the required variables (like CI) because server modules check them on import. The maintenance scripts (`scripts/prune-*.mjs`, `maintenance.mjs`, `set-admin.mjs`) run through `docker compose run --rm migrate node scripts/…` and open their owner connection via `withAdminClient` / `runScript` from `scripts/lib/db.mjs`. `web` has a healthcheck against `/api/health`.

Note: since `postgres:18` the data volume mounts at `/var/lib/postgresql`, not `/var/lib/postgresql/data`.

## Testing

New behavior is written test-first. For anything touching authorization, verify the test actually catches a regression by temporarily breaking the policy or check and watching it fail — several tests in this repo were only made meaningful that way.

Integration tests need `pnpm test:db:up` first. They run serially against one database and reset it between tests.

CI (`.github/workflows/ci.yml`, on push to `main`/`dev` and on PRs) runs `pnpm check`, `typecheck`, `test`, `build`, the integration suite against service containers, `pnpm audit --audit-level high`, and a gitleaks secret scan. Dependabot (`.github/dependabot.yml`) opens weekly update PRs against `dev`; `@types/node` majors are ignored because the types follow the runtime major (Node 22 in `Dockerfile` and CI). The `audit` job fails every PR while a high advisory is open — fix it on `dev` rather than waiting for the Dependabot PR. Actions are pinned to full commit SHAs with a version comment (`uses: owner/action@<sha> # vX.Y.Z`) — pin any new action the same way, resolving annotated tags to the commit. CodeQL runs as GitHub's default setup (no workflow file). `main` is protected: PR only, the four CI jobs must pass, admins included, merge commits only (squash and rebase are disabled).

## UI Rules

- **Mobile-first** — design for touch, not desktop. No hover-only states.
- Fixed bottom nav bar for the authenticated dashboard.
- Icons from `lucide-react`, toasts via `sonner`.
- **Street-sign identity, light/dark switch.** The look comes from the street: German RAL traffic colors (Verkehrsblau `tint`, Verkehrsrot `danger`, Verkehrsgrün `success`, Verkehrsgelb `signal` — a surface with `on-signal` text, never text itself) on concrete (light) or asphalt (dark), and Barlow / Barlow Semi Condensed (SIL OFL, woff2 in `src/app/fonts/`, loaded by `next/font/local` — never `next/font/google`, the build must not need the network). Colors come only from the tokens in `src/app/globals.css` (`bg-canvas`, `bg-surface`, `bg-fill`, `text-secondary`, `text-tint`, `text-danger`, …), each defined once as `light-dark(light, dark)`. They follow the device unless `<html data-theme="light|dark">` pins `color-scheme` (set by the switch in `NavBar` / settings via `src/lib/theme.ts`, stored only in `localStorage`, applied before first paint by an inline head script; `THEME_COLORS` there mirrors `canvas`), and reset to light for print — no raw palette classes (`slate-*`, `red-*`) and no `dark:`. Font sizes come only from the scale `text-caption|footnote|callout|body|headline|title3|title2|title1`, never `text-[Npx]`. Use the shared utilities there instead of ad-hoc classes: `btn` + `btn-primary|secondary|danger|plain` (+ `btn-sm`), `field`/`field-label`, `inset-group`/`list-row`/`section-header`/`section-footer`, `large-title`, `wordmark`, `sign` (+ `sign-urgent`) for reason icons, `segmented`, `switch`, and `plate`/`plate-field` for license plates. Page headers use `src/components/ui/NavBar.tsx`. The only decorative motion is `drop-note` after sending a message; don't add entrance animations.

## Public repository

The repository is public under a proprietary license (`LICENSE`, `SECURITY.md`). Commit only with the GitHub noreply address, and never put real license plates, e-mail addresses or secrets into fixtures, docs or commit messages — gitleaks catches secrets, not personal data.

## Commit Convention

`<type>(<scope>): <description>` — types: `feat`, `fix`, `docs`, `style`, `refactor`, `chore`. Description lowercase and imperative.

## Environment Variables

See `.env.example` for the full annotated list. Required: `DATABASE_URL`, `DATABASE_ADMIN_URL`, `POSTGRES_*`, `APP_DB_PASSWORD`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `SMTP_*`, `MAIL_FROM`, `PROOFS_DIR`, `RATE_LIMIT_SALT`, `MESSAGE_RETENTION_DAYS` (message retention in days, shown in the privacy policy), and `DOMAIN` for the proxy profile. Optional: `TRUSTED_PROXY_HOPS` (default 1), `THROTTLE_RETAIN_DAYS` (default 2), `BACKUP_RETENTION_DAYS` (default 14).
