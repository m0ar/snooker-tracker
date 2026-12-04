# Snooker Tracker

Your snooker game companion, tracking scores and compiling performance metrics to help you get better!

Built as a progressive web app using Svelte/SvelteKit, running on Cloudflare Pages and Cloudflare Workers, using Durable Objects and KV for game states, and D1 for historical results for analysis.

## Developing 🧑‍💻

Running the dev server:

```bash
❯ nvm use --install-if-missing
❯ npm ci
❯ npm run dev
```

You can now visit [http://localhost:5173/](http://localhost:5173/), and you're off to the races! 🏇

### Authentication data

Terraform provisions the `snooker-history` D1 database and binds it to Pages as
`HISTORY_DB`. After provisioning, apply the versioned schema from the repository root:

```bash
npx wrangler d1 migrations apply snooker-history --remote
```

No local Wrangler binding is committed because the database ID is created by Terraform;
a static duplicate would drift from the Pages deployment. Consequently, the default
adapter-based local server renders public pages anonymously and auth registration/login
return `503` until a D1 platform binding is supplied. A missing or temporarily unavailable
binding never prevents anonymous game pages from rendering.

Passwords use a random 16-byte salt and PBKDF2-HMAC-SHA-256 with 600,000 iterations and
a 256-bit derived key. Sessions use 256-bit random browser tokens; only SHA-256 token
hashes are persisted. Production uses a Secure `__Host-snooker_session` cookie (with no
Domain and `Path=/`); local HTTP development uses the explicit `snooker_session_dev`
cookie instead.

Authentication throttling is enforced in D1 before password derivation or user mutation.
Registration permits 5 attempts per client address per 15 minutes. Login permits 30
attempts per client address and 10 per normalized account key per 15 minutes. A successful
login clears that account counter but not its client-address counter. Client addresses come
only from SvelteKit's trusted platform `getClientAddress()` implementation, not request
headers read by application code. Rate-limit keys are SHA-256 digests, counters saturate at
31, expired rows are removed in bounded batches of 100, and each key occupies at most one
row.

A saturated account returns `429`, `Retry-After`, and a JSON challenge contract containing
`challengeRequired: true` and `challenge: { provider: "turnstile", siteKey }`. A retry may
add the single optional `challengeToken` field alongside `username` and `password`. Every
retry still consumes the hard client-address gate. A valid token is bound to the trusted
client address during server-side Cloudflare Siteverify validation and permits one password
verification without clearing the account throttle first. Cloudflare Siteverify enforces the
short-lived token's single-use property, so concurrent or replayed verification cannot permit
another password attempt. Only a successful password verification clears the account counter.
Apply all migrations through `0002_auth_rate_limits.sql` before deploying these handlers.

Production requires a managed Turnstile widget and both Pages environment bindings:

- `TURNSTILE_SITE_KEY` is the widget's public site key.
- `TURNSTILE_SECRET_KEY` is the widget secret and must be configured as an encrypted Pages
  secret, never as a Terraform value, state entry, source file, or log value.

In the Turnstile dashboard, allow both the production custom hostname
`snooker.hubinette.me` and the direct Pages hostname `snooker-tracker.pages.dev` (and add any
future preview hostname explicitly before enabling previews). Configure the two bindings for
the Pages **production** environment in the Cloudflare dashboard; keep the secret encrypted.
Missing, invalid, or unavailable Turnstile configuration never bypasses throttling: saturated
logins continue to receive the generic challenge-required response and no password KDF runs.
The site key is intentionally public; the secret is used only by the server-side binding. The
login UI loads Turnstile only after the server requests it; missing configuration or a failed
widget is shown as unavailable and never bypasses the saturated-account gate.

### Registered-player games

Authenticated users can search registered usernames by a prefix of 2–32 username characters.
Search requires a session, excludes the caller, returns at most 10 `{ id, username }` records,
and is never shared-cacheable. A selected opponent ID is resolved again in D1 when the server
creates a game; the browser cannot supply participant names or creator identity.

Server-created tracked game documents add `creatorId` and two immutable participant snapshots
(`userId` and `username`) to the existing KV document. Only the creator may write scoring events;
the other participant and anonymous visitors have read-only access. Starting another frame for
the pair calls the authenticated creation endpoint and receives a fresh server-generated ID.
Legacy documents without participant metadata still load and retain anonymous update behavior,
but cannot be converted into tracked games, so they remain ineligible for future registered-user
history. Event logs are structurally validated, sequential, limited to 1,000 events, and request
bodies are limited to 256 KiB. No completed-game/history rows are persisted yet, and this feature
requires no new D1 migration beyond the authentication schema.

D1 throttling is intentionally application-level: Cloudflare zone WAF rules for the custom
domain do not necessarily cover the deployment's `*.pages.dev` hostname or preview
hostnames. Operators may add WAF protections as defense in depth, but must retain D1
throttling so custom-domain, Pages, and preview traffic share the same enforcement.

## Hygiene 🚿

Formatting with `prettier` and linting with `eslint`:

```bash
❯ npm run lint
```

Run the test suite:

```bash
❯ npm run test
```

`husky` automatically runs linting and tests in a pre-commit hook. To opt out from this when you just need to get a commit done, you can pass `--no-verify` to `git commit`:

```bash
❯ git commit -m '[WIP] send help' --no-verify
```

## Deployment ☁

Automatically deploys to Cloudflare Pages, sending `main` to [snooker.hubinette.me](https://snooker.hubinette.me) and PR branches to temporary previews.

There configuration is managed in [./terraform](terraform).
