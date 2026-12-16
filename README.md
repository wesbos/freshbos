# Freshbos

Freshbos is open-source, self-hosted invoicing and accounting for freelancers
and small businesses. It runs on your own Cloudflare account (Workers, a
SQLite-backed Durable Object and R2), so your financial data stays in a
database that you own, and the free tier is enough for most small businesses.

If you are moving off FreshBooks, Freshbos can import your existing data. That
is optional: Freshbos works on its own from an empty database.

Built with TanStack Start (React, TanStack Router/Query), Vite, Drizzle and
SQLite on Cloudflare Workers.

![The Freshbos dashboard: outstanding invoices and a profit and loss chart](docs/screenshots/dashboard.png)

A short tour: create an invoice, share it, see what the client sees, then
check the profit and loss report ([MP4 version](docs/tour.mp4)).

![Tour: dashboard, new invoice, share link, client portal, reports](docs/tour.gif)

All screenshots use fictional demo data from `npm run seed:demo` (see
[Development](#development)).

## Features

- Clients and contacts
- Estimates, and invoices with line items, taxes, discounts and partial payments
- A client portal: share a private link so clients can view, accept or pay
- Payments, recorded by hand or through Stripe Checkout (if you configure Stripe)
- Expenses with receipt uploads
- Projects and time tracking
- Reports and basic accounting
- Email for invoices and estimates over SMTP, Resend, Postmark or Nightmail (optional)
- Bank feeds through Plaid (optional)
- Import from FreshBooks (optional)
- Built-in [MCP server](docs/mcp.md) (`/api/mcp`) with personal access tokens (read-only or read-write) for AI assistants

Features that depend on outside services (email, Stripe, Plaid) stay off until
you configure them. Freshbos never pretends something was sent or paid.

## Screenshots

Click a thumbnail for the full-size image.

<table>
  <tr>
    <td align="center"><a href="docs/screenshots/onboarding.png"><img src="docs/screenshots/onboarding.png" width="260" alt="First-run setup"></a><br>First-run setup</td>
    <td align="center"><a href="docs/screenshots/dashboard.png"><img src="docs/screenshots/dashboard.png" width="260" alt="Dashboard"></a><br>Dashboard</td>
    <td align="center"><a href="docs/screenshots/invoices.png"><img src="docs/screenshots/invoices.png" width="260" alt="Invoices"></a><br>Invoices</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/invoice-detail.png"><img src="docs/screenshots/invoice-detail.png" width="260" alt="Invoice"></a><br>Invoice</td>
    <td align="center"><a href="docs/screenshots/client-portal.png"><img src="docs/screenshots/client-portal.png" width="260" alt="Client portal (what your client sees)"></a><br>Client portal (what your client sees)</td>
    <td align="center"><a href="docs/screenshots/estimates.png"><img src="docs/screenshots/estimates.png" width="260" alt="Estimates"></a><br>Estimates</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/expenses.png"><img src="docs/screenshots/expenses.png" width="260" alt="Expenses"></a><br>Expenses</td>
    <td align="center"><a href="docs/screenshots/time-tracking.png"><img src="docs/screenshots/time-tracking.png" width="260" alt="Time tracking"></a><br>Time tracking</td>
    <td align="center"><a href="docs/screenshots/project.png"><img src="docs/screenshots/project.png" width="260" alt="Projects"></a><br>Projects</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/report-profit-loss.png"><img src="docs/screenshots/report-profit-loss.png" width="260" alt="Profit and loss report"></a><br>Profit and loss report</td>
    <td align="center"><a href="docs/screenshots/settings.png"><img src="docs/screenshots/settings.png" width="260" alt="Settings"></a><br>Settings</td>
  </tr>
</table>

## Run it locally

Prerequisites: Node.js 22 or newer (`.nvmrc` pins the version we test with)
and npm. You don't need a Cloudflare account to run Freshbos locally.

```sh
git clone https://github.com/wesbos/freshbos.git
cd freshbos
npm ci
cp .dev.vars.example .dev.vars   # optional: local settings and secrets
npm run dev
```

Open <http://localhost:5173>. `npm run dev` runs the real Worker (API and
Durable Object) inside workerd through the Cloudflare Vite plugin, with hot
reload. Local data is stored in `.wrangler/state/`; delete that folder to
start over with an empty database. On first visit you create your business and
the owner account (see [First-run setup](#first-run-setup)).

## Deploy to your Cloudflare account

1. Log in to Cloudflare (a free account works):

   ```sh
   npx wrangler login
   ```

2. Create the R2 bucket for uploaded files (receipts, logos, attachments):

   ```sh
   npx wrangler r2 bucket create freshbos-receipts
   ```

   To use another name, change `bucket_name` in `wrangler.jsonc`. Optionally
   change `name` in `wrangler.jsonc` to pick your own `*.workers.dev`
   subdomain.

3. Set secrets (all optional; see [Configuration](#configuration)):

   ```sh
   npx wrangler secret put SETTINGS_ENCRYPTION_KEY   # e.g. openssl rand -base64 32
   npx wrangler secret put SETUP_TOKEN               # e.g. openssl rand -hex 16 (see step 5)
   ```

4. Build and deploy:

   ```sh
   npm run deploy
   ```

5. Open the URL Wrangler prints and complete the first-run setup at `/`. The
   URL is public, so the wizard asks for proof that you run the deployment:
   your `SETUP_TOKEN` if you set one, otherwise a one-time setup code that the
   Worker prints to its log. To see it, run `npx wrangler tail` in another
   terminal, reload the setup page and copy the code. Then set `APP_URL` to
   that URL (or your custom domain) in `wrangler.jsonc` `vars` and deploy
   again, so links in emails point to the right place.

Upgrading is the same: `git pull`, `npm ci`, `npm run deploy`. Database schema
migrations run inside the Durable Object automatically.

See [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md) for custom domains,
backups and moving an existing database.

## Configuration

Configuration comes from the Worker's environment: plain settings in
`wrangler.jsonc` `vars`, secrets with `npx wrangler secret put NAME`, and
`.dev.vars` for local development. Every variable is optional and is validated
on the first request; an invalid value fails with a clear error in the Worker
logs (`npx wrangler tail`).

| Variable | Kind | Purpose |
| --- | --- | --- |
| `APP_URL` | var | Public URL, e.g. `https://books.example.com`. Used for links in emails, share links and Stripe redirects |
| `ENVIRONMENT` | var | `development` locally (relaxes origin checks, shows error details). Anything else is production |
| `ALLOWED_ORIGINS` | var | Extra origins allowed to call the API with credentials (comma separated) |
| `APP_EVENTS_RETENTION_DAYS` | var | Days to keep the activity log. Default 365, `0` keeps it forever |
| `SETTINGS_ENCRYPTION_KEY` | secret | 32+ characters. Encrypts secrets saved in Settings (SMTP password, API keys), live bank credentials and the FreshBooks import's client secret and tokens. Required to connect a bank through SimpleFIN or Plaid, and to connect FreshBooks in production |
| `EMAIL_PROVIDER` | var | `smtp` (default), `resend`, `postmark` or `nightmail` |
| `EMAIL_API_KEY` | secret | Resend API key, Postmark server token or Nightmail API key |
| `EMAIL_FROM` / `SMTP_FROM` | var | Sender address. Defaults to the business email in Settings |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | secret | SMTP server. Can also be set in Settings → Email |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | secret | Stripe Checkout ("Pay now") on the client portal. Both are required, and Stripe must be switched on in Settings → Payments. Webhook: `/api/webhooks/stripe` (event `checkout.session.completed`). Can also be set in Settings → Payments |
| `PLAID_CLIENT_ID`, `PLAID_SECRET` | secret | Plaid bank feeds. Can also be set in Settings → Payments |
| `PLAID_ENV` | var | `sandbox` (default) or `production` |
| `PLAID_COUNTRY_CODES` | var | Countries for Plaid Link, comma separated (e.g. `US,CA`). Defaults to the business country |
| `SIMPLEFIN_ALLOWED_HOSTS` | var | Hosts a SimpleFIN access URL may point at. Default `simplefin.org,*.simplefin.org` |
| `FRESHBOS_ENCRYPTION_KEY` | secret | Optional, 32+ characters. An older, separate key for bank credentials; when unset they use `SETTINGS_ENCRYPTION_KEY` |
| `SETUP_TOKEN` | secret | 12+ characters. The first-run setup wizard asks for it. Without it, a deployed Worker asks for a one-time code printed to its log (`npx wrangler tail`) |
| `ADMIN_SEED_TOKEN` | secret | 16+ characters. Enables `/api/admin/*`, used to load an imported database. Those endpoints don't exist without it |

Email: SMTP works on Workers through Cloudflare TCP sockets, on port 587
(STARTTLS) or 465 (TLS). Port 25 is blocked by Cloudflare. If your provider
offers an HTTP API, `EMAIL_PROVIDER=resend`, `postmark` or `nightmail` with
`EMAIL_API_KEY` is the most reliable option. Without any email configuration,
sending is disabled and the app says so; nothing is marked as sent.

Business details (name, address, currency, timezone, tax numbers, invoice
defaults) are not environment variables. You set them in the app, under
Settings.

## First-run setup

A fresh install has no users and no default password. The first time you open
Freshbos, it shows a setup wizard where you:

1. Enter your business details: name, country, currency and timezone.
2. Create the owner account (email and password).
3. Optionally import from FreshBooks (Settings → Import from FreshBooks, any time later).

After setup, the wizard is disabled. The owner and admins add other people by
inviting them. There is no open sign-up.

Every page works with an empty database, so you can start by adding your first
client and sending an invoice.

## Importing from FreshBooks (optional)

The easiest way is in the app: Settings → Import from FreshBooks. See
[docs/importing-from-freshbooks.md](docs/importing-from-freshbooks.md). The
steps below are the advanced/offline command-line path.

Import runs locally from a development checkout. It reads your FreshBooks
account into a local SQLite file (`./data/freshbos.sqlite`), which you then
load into your deployed Worker. The local tools read `.env` (copy
`.env.example`). The deployed Worker never reads it, but `npm run dev` falls
back to `.env` when there is no `.dev.vars`, so create `.dev.vars` too (copy
`.dev.vars.example`) to keep the import credentials out of the local Worker.

1. Create an app in the FreshBooks developer portal
   (<https://my.freshbooks.com/#/developer>) and set its redirect URI.
2. Put `FRESHBOOKS_CLIENT_ID`, `FRESHBOOKS_CLIENT_SECRET` and
   `FRESHBOOKS_REDIRECT_URI` in `.env`.
3. Authorize, and save the token under `data/`:

   ```sh
   npm run freshbooks:auth-url                      # open the printed URL and approve
   npm run freshbooks:token -- --code=CODE          # exchange the code from the redirect
   ```

4. Export a read-only snapshot, download attached files, import, and validate.
   The account and business IDs are discovered automatically; when the login
   has several businesses, the export lists them and asks you to set
   `FRESHBOOKS_BUSINESS_ID` in `.env`:

   ```sh
   npm run freshbooks:export      # add -- --only=clients,invoices for a subset
   npm run freshbooks:files
   npm run freshbooks:import
   npm run freshbooks:validate
   ```

5. Load the result into your Worker. Set the same `ADMIN_SEED_TOKEN` on the
   Worker (`npx wrangler secret put ADMIN_SEED_TOKEN`) and in `.env`, deploy,
   then:

   ```sh
   npm run cf:export-seed -- --seed-url https://freshbos.<your-subdomain>.workers.dev
   ```

   Seed a fresh deployment, before running the setup wizard. Imported users
   have no Freshbos password, so the wizard then asks for a one-time setup
   code that the Worker prints to its log (`npx wrangler tail`, then reload
   the page). Enter the owner's email from the import to claim that account.
   Afterwards remove the seed token so the seeding endpoints disappear:
   `npx wrangler secret delete ADMIN_SEED_TOKEN`.

Every imported record keeps its raw FreshBooks JSON in `source_records`. The
core resources are also normalized into the app's own tables. Snapshots under
`data/` contain your private financial data: never commit them.

## Backups

The Durable Object holds your data and uploaded files are in your R2 bucket.
With `ADMIN_SEED_TOKEN` set on the Worker, `npm run backup` exports every
table to a SQL file plus a script that downloads the files from R2, and
`npm run restore` loads such a backup back in:

```sh
ADMIN_SEED_TOKEN=... npm run backup -- --url https://books.example.com
ADMIN_SEED_TOKEN=... npm run restore -- --url https://books.example.com --file backups/freshbos-<time>/database.sql --yes
```

See [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md#backups) for what is
and isn't covered.

## Development

```sh
npm ci
npm run dev          # app + API + Durable Object in workerd, http://localhost:5173
```

How the API is built (TanStack Start server routes calling the database
Durable Object over Workers RPC) is described in
[docs/api-architecture.md](docs/api-architecture.md).

Run the checks before you open a pull request:

```sh
npm run typecheck
npm test
npm run build
```

To try the app with data in it, fill an empty install with fictional demo
data (a business, clients, a year of invoices, payments, estimates, expenses, a
project with time entries and a team invite). It uses the public API only and
refuses to run on an install that is already set up:

```sh
FRESHBOS_PERSIST_DIR=/tmp/fb-demo npm run dev        # a throwaway, empty database
npm run seed:demo -- http://localhost:5173           # prints the demo login
```

Set `SEED_DEMO_PASSWORD` to choose the demo password, and `SETUP_TOKEN` if the
install asks for one. The screenshots in this README are taken from that data.

`npm run smoke -- http://localhost:5173` runs an end-to-end smoke test against
a running instance with an empty database (`FRESHBOS_PERSIST_DIR=/tmp/fb npm
run dev` gives you a throwaway one). CI (`.github/workflows/ci.yml`) runs
typecheck, tests, the build, `wrangler deploy --dry-run` and the smoke test
against both `vite dev` and `vite preview`.

After changing `wrangler.jsonc` bindings, run `npm run cf-typegen` to refresh
`worker-configuration.d.ts`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

[MIT](LICENSE)
