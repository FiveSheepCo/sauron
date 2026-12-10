# Sauron

> Infrastructure Observation Platform

Sauron watches over all of the bad things happening, of which there are hopefully none.

It's a private dashboard for the health of backend services on Cloudflare, with alerting by email and detailed incident reports. It runs as a single Cloudflare Worker (Hono API, React dashboard, cron-triggered checks, D1 storage) behind Cloudflare Access. See [AGENTS.md](AGENTS.md) for goals, design decisions, and conventions.

What it can check:

- **Health** of your Workers over a service binding (a `Health` entrypoint with a `check()` method), and **reachability** of their public domains.
- **Worker errors** from Workers Observability and **AI Gateway errors** from Cloudflare's analytics, plus an **inventory** that flags Workers and gateways nobody monitors.
- **App Store Server Notifications** reaching your receiver (daily test notifications, undelivered notifications, notification setup) and **sales reports**.
- **OpenRouter** usage, credit runway, models behind your aliases, and **AI spend compared with App Store proceeds**.

## Getting started

Requires Node.js 24 and pnpm 10.

```sh
pnpm install
pnpm dev          # http://localhost:5173
```

## Setting up an instance

An instance is configured by two files at the repository root, outside `src/`. This repository ships them as neutral examples; replace their values with your own. To keep your instance private and still pull updates, create a private repository for it, add this one as the `upstream` remote, and mark your configuration files `merge=ours` (see "Instance configuration" in [AGENTS.md](AGENTS.md)).

1. **`sauron.cloudflare.ts`** holds the deployment values: Cloudflare account ID, Worker name, custom domain, the Access team domain and application AUD tag, the D1 database, the run queue, the email sender addresses, the `integrations` you use (`cloudflareApi`, `appStore`, `openRouter`), and the `Health` service bindings. It must not import anything.
2. **`sauron.config.ts`** says what to monitor: dashboard areas, services and their checks, alert rules, and email recipients.
3. **Cloudflare resources:** create the D1 database (`cf d1 create`) and the queue, put their names and IDs in `sauron.cloudflare.ts`, and set up Cloudflare Email Sending for the sender's subdomain.
4. **Cloudflare Access:** create a self-hosted Access application for the domain with a policy listing the people allowed in, and copy its AUD tag. Sauron has no login of its own, and its API rejects requests without a valid Access token.
5. **Secrets:** put the secrets of each enabled integration in `.dev.vars` (see "Credentials" in [AGENTS.md](AGENTS.md)). Only the integrations you list are declared, so you don't need the others.
6. **Database:** apply the migrations with `cf d1 migrations apply <database ID>` (add `--local --persist-to .cloudflare/state` for the local dev database).
7. **Deploy** with `pnpm deploy`, uploading secrets with `cf deploy --mode production --secrets-file .dev.vars` the first time.

Run `pnpm typecheck` and `pnpm test` after changing either file: the types catch unknown bindings and schedules, and the tests catch invalid configurations and missing integrations.

## Commands

| Command          | What it does                                               |
| ---------------- | ---------------------------------------------------------- |
| `pnpm dev`       | Local dev server with local D1 (`cf dev`)                  |
| `pnpm typecheck` | Regenerate Worker types and typecheck the Worker and app   |
| `pnpm test`      | Run the tests (Vitest)                                     |
| `pnpm check`     | Format and lint check (Biome)                              |
| `pnpm build`     | Production build (`cf build`), no credentials needed       |
| `pnpm deploy`    | Deploy to Cloudflare (`cf deploy --mode production`)       |

## License

[MIT](LICENSE)
