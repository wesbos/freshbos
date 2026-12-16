# Deploying Freshbos to Cloudflare

Freshbos runs only on Cloudflare Workers. One Worker serves the web app and the
API (TanStack Start), data lives in a SQLite-backed Durable Object, and
uploaded files live in R2. The quick version is in the
[README](../README.md#deploy-to-your-cloudflare-account); this page has the
details.

## How it is laid out

- **Worker:** `src/server.ts` (TanStack Start). It renders the HTML shell for
  app pages and handles `/api/*` with Start server routes. See
  [api-architecture.md](api-architecture.md).
- **Database:** a single SQLite-backed Durable Object (`FreshbosDatabaseDO`).
  The Worker always talks to the instance named `primary`, so one deployment
  holds one business. For several businesses, deploy the Worker several times
  under different names. Schema migrations run inside the Durable Object on
  first use after each deploy.
- **Files:** receipts, logos and attachments go to the R2 bucket bound as
  `FILES` (`freshbos-receipts` by default).
- **Static assets:** `vite build` writes the client bundle to `dist/client`,
  which Workers Assets serves.

## Prerequisites

- A Cloudflare account. Durable Objects with SQLite storage are available on
  the free plan; enable R2 once in the dashboard.
- Node.js 22 or newer and `npm ci`. Wrangler is a pinned dev dependency, so
  use `npx wrangler`.

## First deploy

```sh
npx wrangler login
npx wrangler r2 bucket create freshbos-receipts   # or change bucket_name in wrangler.jsonc
npm run deploy                                    # vite build && wrangler deploy
```

Open the printed URL and complete the setup wizard at `/`. The URL is public,
so whoever finishes setup becomes the owner. To stop a stranger from claiming
it first, the wizard asks for proof that you run the deployment: the
`SETUP_TOKEN` secret if you set one (`npx wrangler secret put SETUP_TOKEN`),
otherwise a one-time setup code the Worker prints to its log. Run
`npx wrangler tail`, reload the setup page, and copy the code. Then set
`APP_URL` (see below) and deploy again.

To check a build without deploying: `npm run build && npx wrangler deploy --dry-run`.
To run the built Worker locally: `npm run preview`.

## Configuration

Plain settings go in `wrangler.jsonc` under `vars`. Secrets go in with
`npx wrangler secret put NAME` (and in `.dev.vars` for local development; see
`.dev.vars.example`). `wrangler.jsonc` lists every variable. They are
validated on the first request; problems are reported in the Worker logs
(`npx wrangler tail`).

```jsonc
// wrangler.jsonc
"vars": {
  "ENVIRONMENT": "production",
  "APP_URL": "https://books.example.com"
}
```

```sh
npx wrangler secret put SETTINGS_ENCRYPTION_KEY   # openssl rand -base64 32
npx wrangler secret put EMAIL_API_KEY             # with EMAIL_PROVIDER=resend|postmark|nightmail
npx wrangler secret put STRIPE_SECRET_KEY
npx wrangler secret put STRIPE_WEBHOOK_SECRET     # webhook URL: <APP_URL>/api/webhooks/stripe
```

After changing bindings in `wrangler.jsonc`, run `npm run cf-typegen`.

## Custom domain

Add a custom domain to the Worker in the Cloudflare dashboard (Workers &
Pages → your Worker → Settings → Domains & Routes), then set `APP_URL` to it.

## Email

- **HTTP providers (recommended):** `EMAIL_PROVIDER=resend`, `postmark` or
  `nightmail`, plus the `EMAIL_API_KEY` secret (or choose the provider and
  enter its key in Settings → Email).
- **SMTP:** set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` (or use
  Settings → Email). The Worker connects with Cloudflare TCP sockets: port 465
  (TLS) or 587 (STARTTLS, required before credentials are sent). Cloudflare
  blocks outbound port 25.

Without email configured, sending returns a clear error and nothing is marked
as sent.

## Moving an existing database to the Worker

Import from FreshBooks (or keep any local Freshbos SQLite database) on your
computer, then copy it into the Durable Object:

```sh
npx wrangler secret put ADMIN_SEED_TOKEN   # 16+ characters; also put it in .env
npm run deploy
npm run cf:export-seed -- --seed-url https://freshbos.<your-subdomain>.workers.dev
```

This posts the database in batches to `/api/admin/seed-sql` and uploads stored
files to `/api/admin/seed-r2/<key>`. Both need the `ADMIN_SEED_TOKEN` bearer
token and return 404 when the secret isn't set. Delete the secret when you are
done (`npx wrangler secret delete ADMIN_SEED_TOKEN`). Treat everything under
`data/` as private financial data.

## Backups

Take your own backups with the admin endpoints. They need the
`ADMIN_SEED_TOKEN` secret on the Worker (`npx wrangler secret put
ADMIN_SEED_TOKEN`) and the same value in your shell:

```sh
ADMIN_SEED_TOKEN=... npm run backup -- --url https://books.example.com [--dest ./backups]
```

This writes `backups/freshbos-<time>/` with:

- `database.sql`: every table's rows (GET/POST `/api/admin/export`). Sign-in
  sessions and one-time links are left out. It contains password hashes, bank
  credentials and Settings secrets (encrypted when `SETTINGS_ENCRYPTION_KEY` is
  set), so keep it private.
- `manifest.json`: row counts per table.
- `download-files.sh`: one `npx wrangler r2 object get` per stored file
  (receipts, logos, attachments). Run it from that directory to copy the files.

To restore into the same or a new deployment (this replaces ALL its data and
signs everyone out):

```sh
ADMIN_SEED_TOKEN=... npm run restore -- --url https://books.example.com --file backups/freshbos-<time>/database.sql --yes
```

Then upload the files with `npx wrangler r2 object put <bucket>/<key> --remote
--file files/<key>`, keeping the same keys. A new deployment needs the same
`SETTINGS_ENCRYPTION_KEY` (and `FRESHBOS_ENCRYPTION_KEY`, if you used it) to
read encrypted secrets.

Cloudflare also keeps 30 days of point-in-time recovery for SQLite-backed
Durable Objects, but Freshbos has no button for it: restoring a bookmark needs
your own Worker code (see Cloudflare's Durable Objects PITR documentation).
R2 objects are durable but not versioned unless you turn that on.

## Local development

```sh
npm run dev
```

Runs the Worker, the Durable Object and R2 locally in workerd through the
Cloudflare Vite plugin. Local data is in `.wrangler/state/`. Set
`FRESHBOS_PERSIST_DIR=/some/tmp/dir` to use a throwaway directory instead.
