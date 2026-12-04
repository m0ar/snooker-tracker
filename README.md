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
hashes are persisted.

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
