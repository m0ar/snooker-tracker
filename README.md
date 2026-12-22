# Snooker Tracker

Your snooker game companion, tracking scores and compiling performance metrics to help you get better!

Built as a progressive web app using Svelte/SvelteKit, running on Cloudflare Pages and Cloudflare Workers, using Durable Objects and KV for game states, and D1 for historical results for analysis.

## Accounts and statistics 📊

Playing needs no account. Signed in users can also start a game against another user, or against a named guest. Only the players of such a game can change it, and once it is over the result is recorded. Anyone with a game's id can watch it, but only its players see the names. The statistics pages show the record against each opponent, from finished games only. Guests are private to the user who played them, and are told apart by name, regardless of case.

## Developing 🧑‍💻

Running the dev server:

```bash
❯ nvm use --install-if-missing
❯ npm ci
❯ npm run dev
```

You can now visit [http://localhost:5173/](http://localhost:5173/), and you're off to the races! 🏇

### Local database 🗄

Accounts are stored in D1. To sign up and log in locally, first create the tables in your local database, which lives in `.wrangler/`:

```bash
❯ npm run db:migrate:local
```

Run it again whenever a new file shows up in [./migrations](migrations). Playing without an account works fine without it. The local binding is configured in `wrangler.dev.toml`.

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

### Database migrations

The deploy does not apply migrations, so run them yourself once `terraform apply` has created the database, and before merging code that needs a new one. Copy `wrangler.dev.toml` to `wrangler.prod.toml` (git ignores it), set `database_id` to the id of `snooker` as listed by `npx wrangler d1 list`, and then:

```bash
❯ npx wrangler d1 migrations apply snooker --remote --config wrangler.prod.toml
```
