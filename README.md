# Snooker Tracker

Your snooker game companion, tracking scores and compiling performance metrics to help you get better!

Built as a progressive web app using Svelte/SvelteKit on Cloudflare Pages and Workers. D1 is authoritative for registered-player game state and history; KV is retained only as authenticated, read-only compatibility data for old links.

## Developing 🧑‍💻

Development and production builds use the exact Node.js `24.23.0` runtime pinned in `.nvmrc` and
`package.json`. Install and verify that runtime before installing dependencies:

```bash
❯ nvm use --install-if-missing
❯ node --version
v24.23.0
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
adapter-based local server renders public pages anonymously and D1-backed authentication, game
setup, legacy lookup, search, and statistics return `503` until a platform binding is supplied.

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
another password attempt. Siteverify responses must also be bound to the exact `login` action;
missing or different actions fail closed. Only a successful password verification clears the
account counter. Apply all nine migrations through `0009_trim_existing_sessions.sql` before
deploying these handlers. Successful register/login batches perform globally bounded cleanup of at
most 100 expired sessions and retain at most 10 sessions per user. Login rotates a presented token,
then deterministically retains the new current session and newest remaining sessions. Migration
`0009` trims pre-existing users above that cap to the newest 10 by `created_at DESC, token_hash DESC`
and preserves the same future-insert trigger behavior; expiration cleanup remains separate and
bounded.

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

Migration `0003_tracked_games.sql` adds the authoritative `tracked_games` D1 table. A tracked row
contains its server-generated ID, creator foreign key, immutable participant IDs and display-name
snapshots, validated event payload, server-derived state payload, status, timestamps, and an integer
revision. Creator/participant and status indexes support later history work, but no history
aggregation is performed yet.

Only the creator may write scoring events; the other participant and anonymous visitors have
read-only access to high-entropy tracked URLs. Updates are a single compare-and-swap (`UPDATE ... WHERE game_id = ? AND
creator_id = ? AND revision = ?`) and return the newly acknowledged revision. D1 writes use its
primary semantics, while authoritative reads and failed-CAS classification request a
`first-primary` session when the runtime supports D1 sessions. This deliberately avoids replica
lag turning a newly created game into a legacy game or misclassifying an optimistic-concurrency
conflict. The client flushes and acknowledges the latest revision before it creates/navigates to a
new frame for the same server-authorized pair. While a tracked game has unacknowledged changes,
internal navigation and logout are deferred until that revision is saved; failures leave the user on
the game and signed in. Browser unloads and external navigation use the standard unsaved-page
confirmation because they cannot reliably await an asynchronous write.

KV is compatibility data, not authority. Every legacy read requires an authenticated session, a
trusted platform client address, and both account and address D1 limits (30 attempts per 15-minute
fixed window). This applies to old low-entropy mnemonic IDs: possession of an ID is no longer read
or write authorization. A KV value is interpreted by taking only its event log and requested key;
forged creator, participant, or revision fields are discarded. Legacy data remains visible as a
sanitized Player 1/Player 2 frame, but the UI is read-only. All legacy/untracked POSTs—including an
arbitrary unused key—return `410`; no public endpoint writes KV or creates a missing D1 row. `/game`
without a server-created ID redirects to authenticated setup, and clients no longer generate
mnemonic IDs. Existing KV documents are not migrated or deleted.

Migration `0005_creation_security.sql` adds nullable creation metadata, a partial unique index on
`(creator_id, creation_key)`, durable hashed creation/read counters, and transactional creation
guards. New creation keys are UUID v4 values generated once per UI attempt and reused after network
failure. The same creator/key/opponent returns the original game ID and status; changing the
opponent conflicts. Concurrent duplicates converge through the unique index and do not add a row or
successful-creation counter charge. Keys are never returned in game DTOs. Tracked IDs remain server-generated UUIDs and
are checked against D1 and KV before insertion.

Migration `0008_opponent_consent_and_hygiene.sql` adds consent, session hygiene, and a pre-work
creation-attempt gate. Every same-origin authenticated creation request is atomically charged after
`HISTORY_DB` and a trusted client address are available but before its body is read or parsed and
before semantic validation, opponent lookup, ID allocation, active-cap handling, or idempotency
resolution: 60 attempts per account and trusted address in a 15-minute fixed window. Malformed,
wrong-content-type, oversized, invalid, duplicate, missing-opponent, and capped requests therefore
consume attempts. Unauthenticated, cross-origin, missing-binding, and missing-trusted-address
requests fail before the gate by design. New allocations remain separately limited to 10 per creator account and 30 per
trusted client address per 15-minute fixed window; identifiers are SHA-256 hashes and raw addresses
are never stored. Both paired gates check exhausted dimensions before inserting rotating counterpart
rows, leave no temporary attempt residue, and return the maximum applicable `Retry-After` with
`Cache-Control: no-store`. A creator may have at most five active tracked games. Completed frames free that active capacity, but
migration `0006_atomic_security_guards.sql` reacquires it with a durable serialized trigger before an
undo may reactivate a completed row. Creation and reactivation therefore cannot race above five.
Account/address rate exhaustion returns `429` with `Retry-After` for the latest-expiring exhausted
gate and `Cache-Control: no-store`; either active-cap guard returns `409`. Migration
`0007_required_creation_keys.sql` requires canonical lowercase UUID-v4 creation keys on every new
tracked row and on any explicit key update. Historical null keys remain compatible because the
triggers are not retroactive and gameplay updates do not write `creation_key`. Missing trusted
addresses fail closed. These D1 controls cover custom and `pages.dev` hostnames independently of
optional WAF rules.

New and historical tracked rows start with nullable opponent acceptance and therefore remain pending
until the selected `player_two` explicitly accepts. The authenticated same-origin acceptance POST is
an atomic compare-and-set and is idempotent under retries/concurrency, always returning the one
stored timestamp. Creator, third-party, and cross-origin attempts are rejected; participant/creator
metadata and acceptance are immutable after acceptance. Pending scoring is rejected by both the
application precheck and D1 trigger. Opponents are always read-only, while creators see waiting
controls until acceptance. Pending invitation discovery returns only the authenticated opponent's 20
newest invitations and shares the 120-per-15-minute search account/address gate.

Every submitted event history is structurally checked and replayed through the server-safe snooker
state machine. Replay enforces contiguous sequence and timestamp order, the legal actor and ball,
respot toss/choice order and actor, and completion as a terminal state; D1 state is derived only
from that replay. Logs remain limited to 1,000 events. The 256 KiB request limit is enforced while
streaming bytes (including chunked or falsely declared bodies), before fatal UTF-8 decoding and
JSON parsing. Deploy the schema migration before application code because tracked creation returns
`503` if the D1 table/binding is unavailable.

Migration `0004_completed_game_results.sql` adds queryable final scores, winner slot and stable user
ID, each player's longest consecutive-pot chain and highest points break, and completion time to the
same authoritative row. The migration rebuilds `tracked_games` to add cross-column consistency
checks and history/head-to-head indexes. Existing active rows retain null result fields. Existing
completed rows are backfilled from their server-derived `state_json` and `events_json`; because the
old schema had no completion timestamp, their `updated_at` is used as the historical best estimate.
Apply `0004` before deploying result-writing code.

A tracked save writes events, replayed state, status, revision, and all result fields in one
creator-and-expected-revision compare-and-swap. Result scores and break metrics are always computed
from the replayed event log, never from request state. The first active-to-completed transition sets
`completed_at`; another valid save of that completed snapshot preserves it. Undoing the terminal
event legitimately returns the row to active and atomically clears every result field and
`completed_at`. A later legal completion writes one replacement result and a new completion time on
the same game row. Reads replay and re-check stored state and result values, failing closed on any
mismatch. KV-only and forged/pre-cutover games never enter this path and remain ineligible for
results.

### Player statistics

Signed-in players can open **Stats** from the main navigation. The page always shows their career
summary and reuses the bounded registered-username prefix search to select a different player. A
selection adds that player's career summary and an unordered head-to-head comparison. Navigating
there uses normal internal routing, so an active tracked frame is saved before the route changes.
Usernames and career metrics are discoverable only to authenticated users. Search and statistics
are each bounded by D1-backed account and trusted-address limits of 120 requests per 15-minute
fixed window and return `429`/`Retry-After`/`Cache-Control: no-store` when exhausted. Migration
`0006_atomic_security_guards.sql` makes one serialized D1 decision for both hashed dimensions: an
exhausted gate aborts before the other can be created or changed, while an allowed request charges
both and removes its temporary attempt row in the same statement. Expired windows reset, cleanup is
bounded, and simultaneous exhaustion reports the later expiry. The 30-request legacy-read gates use
the same atomic mechanism. Personalized statistics and search responses always use
`Cache-Control: no-store`.

Statistics include only authoritative `tracked_games` rows whose status is `completed`, whose
opponent consent timestamp is present, and whose queryable result columns are internally consistent.
Active frames, pending/unaccepted completions (including historical rows left pending by migration
`0008`), anonymous/legacy KV links, and unverified pre-cutover documents do not count. Career totals include completed frames against every
registered opponent; head-to-head totals include the same metrics for only the selected pair,
regardless of which participant slot each player occupied or who created the frame.

- **Games, wins, and losses** count completed frames. The stored winner ID determines the winner;
  final score is never used as a win count.
- **Cumulative score** is the sum of that player's final frame points.
- **Longest pot chain** and **highest break** are maxima across the included frames, measured in
  pots and points respectively.
- **Win rate** is wins divided by games and displayed to at most one decimal place. With no games,
  all totals/maxima are zero and the win rate is explicitly `0%`.

`GET /api/statistics` returns the authenticated player's career summary. Supplying one validated
`opponent` user ID returns both career summaries plus their head-to-head totals. The contract sends
integer games/wins rather than a floating-point ratio so clients can format the rate consistently;
user objects contain only ID and username.

Production Vite builds do not emit public browser or server source maps; local development and test
diagnostics remain enabled. Every normal, authenticated, API, and fallback error response carries
`nosniff`, strict-origin referrer policy, a restrictive browser permissions policy, and CSP. SvelteKit
page CSP uses framework-generated nonces/hashes and permits only this origin plus Cloudflare
Turnstile's challenge script/frame/connect origin; `frame-ancestors 'none'`, `base-uri 'self'`, and
`form-action 'self'` are enforced. Dynamic HSTS (`max-age=31536000; includeSubDomains`) is emitted
only by production code serving HTTPS. The repository-root `_headers` source adds the same baseline
headers and a document-inert, static-only CSP to `/_app/*` and `/favicon.png`; the Cloudflare adapter
merges its generated asset cache rules into that file. These paths are excluded from the Pages worker
by generated `_routes.json`, so dynamic pages—including the Turnstile login flow—continue to use the
hook/framework nonce-aware CSP rather than the static policy. The direct Pages hostname and all custom
hostnames must remain HTTPS-only at the edge; configure Cloudflare **Always Use HTTPS** before relying
on either dynamic or static HSTS, and stage `includeSubDomains` only where every covered hostname
supports HTTPS.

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

Cloudflare Pages detects the repository's `.nvmrc` during dependency installation and production
builds, so the build image uses Node.js `24.23.0`. Do not configure a different `NODE_VERSION` in the
Pages build environment; if an explicit dashboard override is required, it must also be `24.23.0`.
Terraform configures the Pages build command as `npm run build:pages`. It runs Vite and then validates
the direct Cloudflare adapter's deployable artifact in `.svelte-kit/cloudflare`, so routing or merged
security-policy drift fails the deployment build. Verify the same path from a clean build directory
with:

```bash
rm -rf .svelte-kit
CF_PAGES=1 npm run build:pages
npm run test:pages-artifact
```

`npm run build` remains available as an unvalidated local Vite build; deployment automation must use
`npm run build:pages`.

The deployment configuration is managed in [./terraform](terraform).
