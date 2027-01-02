# BosBooks

BosBooks is open-source, self-hosted invoicing and accounting for freelancers
and small businesses. It runs on your own Cloudflare account (Workers, a
SQLite-backed Durable Object and R2), so your financial data stays in a
database that you own, and the free tier is enough for most small businesses.

If you are moving off FreshBooks, BosBooks can import your existing data. That
is optional: BosBooks works on its own from an empty database.

> **BosBooks was called Freshbos until v0.8.26.** Only the name changed: existing
> installs keep their Worker name `freshbos`, and there is nothing to do when
> updating. The repository is still at `github.com/wesbos/freshbos`.
>
> FreshBooks is a trademark of its owner; BosBooks is not affiliated with or
> endorsed by FreshBooks.

> **Status: feature complete, beta software.** BosBooks covers nearly everything
> FreshBooks does ([parity list](docs/freshbooks-parity.md)) and has been through
> several rounds of end-to-end testing. We're cautiously optimistic about its
> stability, but it's new: keep backups, and check the numbers before you rely
> on them. **Please try it and [send feedback](https://github.com/wesbos/freshbos/issues):**
> bugs, rough edges and missing features all help.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wesbos/freshbos)

**Or have your AI agent install it.** Paste this into Claude Code, Codex, Cursor or any coding agent:

```text
Install BosBooks for me: https://github.com/wesbos/freshbos
Follow its AGENTS.md: deploy it to my Cloudflare account and walk me through setup.
If anything is unclear, broken or missing, draft an issue for that repo and
ask me before filing it (search first; never include keys, passwords or my
financial data).
```

![The BosBooks dashboard: outstanding invoices and a profit and loss chart](docs/screenshots/dashboard.png)

A short tour: create an invoice, share it, see what the client sees, then
check the profit and loss report ([MP4 version](docs/tour.mp4)).

![Tour: dashboard, new invoice, share link, client portal, reports](docs/tour.gif)

All screenshots use fictional demo data from `pnpm run seed:demo`.

## Features

- **Invoices and estimates:** taxes, discounts, deposits, payment schedules, partial payments, credit notes, attachments, and a client portal where clients view, accept, comment and pay
- **Agreements** your clients e-sign, with templates, several signers, a countersignature and a signed PDF with an audit trail ([docs](docs/agreements.md))
- **Recurring invoices** issued and emailed on schedule, with automatic card charging ([docs](docs/recurring-invoices.md))
- **Reminders and late fees**, payment receipts and owner notifications
- **Payments** recorded by hand or through Stripe or PayPal, with refunds, AutoPay (cards and bank accounts), Charge card and checkout links
- **Expenses:** receipt scanning, emailed-in receipts, AI categorization, recurring expenses, mileage, bills and vendors ([receipts](docs/receipts.md), [AI](docs/ai-categorization.md), [recurring](docs/recurring-expenses.md))
- **Time tracking, projects and retainers**
- **Reports, accounting and bank reconciliation**, with bank feeds through Plaid or SimpleFIN
- **Documents in 15 languages**, per client (all of FreshBooks' languages)
- **Team accounts** with roles, [two-factor sign-in and passkeys](docs/two-factor-and-passkeys.md), and optional [single sign-on (OIDC)](docs/oidc.md)
- **[Several businesses](docs/multiple-businesses.md)** under one login, with a role in each (FreshBooks: the business menu)
- **Light and dark mode** on phones and computers. [Install the app and enable push notifications](docs/configuration.md#install-as-an-app-and-push-notifications).
- **[Off-site backups](docs/offsite-backups.md)** with automatic, encrypted copies in Google Drive, R2 in another account, Backblaze B2 or AWS S3
- **[Connect your AI assistant](docs/mcp.md)** (Claude, ChatGPT, Codex, Cursor and more) over MCP to ask about your books, run reports and draft invoices
- **[Full-parity CLI](docs/cli.md)** (`bosbooks` / `freshbos`) for scripts, pipelines and AI agents in code mode, with JSON, JSONL, CSV and table output
- **[Webhooks](docs/webhooks.md)** for Zapier, Make, n8n and your own apps
- **[Time from another app](docs/time-intake.md)**: a time tracker or your own script sends a day at a time, and sending it twice is safe
- **[Plugins](docs/plugins.md)**: connect Toggl, and your time there comes into BosBooks every hour (needs the Workers Paid plan)
- **[Import from FreshBooks](docs/importing-from-freshbooks.md)**. To move saved cards from FreshBooks Payments, [request a separate transfer through Stripe](docs/moving-saved-cards-from-freshbooks.md). To see whether the numbers came over right, [check your reports against FreshBooks](docs/importing-from-freshbooks.md#check-your-reports-against-freshbooks). See [how BosBooks compares feature by feature](docs/freshbooks-parity.md).
- **[Import from other invoicing apps](docs/importing-from-other-apps.md)**: clients, invoices with their lines, and payments, from CSV exports

Email, Stripe, PayPal and bank feeds stay off until you configure them.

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

## Install

Before deploying with either method, turn on R2 in the Cloudflare dashboard under **Storage & databases → R2 → Overview**. R2 asks for a payment method and includes 10 GB of free standard storage for receipts, logos and attachments. [Cost examples and how to deploy without R2](docs/deploy-cloudflare.md#new-or-free-cloudflare-account-turn-on-r2-first).

### One click

1. Click **Deploy to Cloudflare** above.
2. In the Cloudflare dashboard, open your Worker → **Settings → Variables and Secrets** and add two **Secrets**:
   - `SETTINGS_ENCRYPTION_KEY`: `openssl rand -base64 32` (keep a copy)
   - `SETUP_TOKEN`: `openssl rand -hex 16`
3. Open your `*.workers.dev` URL and finish setup with the `SETUP_TOKEN`. [Set `APP_URL`](docs/deploy-cloudflare.md#configuration) to your public URL and redeploy.

### Command line

For deployment and local development, use Node.js 24.22+ (24.x) or 26.12+ (26.x) and [pnpm](https://pnpm.io/installation) 11.28.4 or newer. If an older pnpm fails with `ENOEXEC`, run `pnpm self-update`.

```sh
git clone https://github.com/wesbos/freshbos.git && cd freshbos
pnpm install
pnpm exec cf auth login
pnpm run deploy
```

Add the two secrets above, open the printed URL and finish setup. Then set `APP_URL` and redeploy. You can also [set the secrets on the first deploy](docs/deploy-cloudflare.md#first-deploy-cli).

### Run it locally

Use the same Node.js and pnpm versions as above. No Cloudflare account is needed.

```sh
git clone https://github.com/wesbos/freshbos.git && cd freshbos
pnpm install
pnpm run dev
```

Open http://localhost:5173 to set up your business. To try fictional data instead, leave the server running and run `pnpm run seed:demo` in a second terminal in the same folder **before setup**. It prints the demo login.

## Updating

Owners and admins with Settings access see a banner for new releases. With email enabled, they also get security release alerts.

If you used **Deploy to Cloudflare**, the **Update Freshbos** workflow checks weekly for releases. Verify that the update pull request comes from your own `freshbos-update` branch before merging it to deploy. For command-line installs, [update and redeploy from the CLI](docs/updating.md#if-you-deployed-with-the-cli).

## Docs

- [Deploying to Cloudflare](docs/deploy-cloudflare.md): free accounts, custom domains, backups
- [Configuration](docs/configuration.md): environment variables, email, Stripe, PayPal
- [Two-factor sign-in and passkeys](docs/two-factor-and-passkeys.md): authenticator apps, backup codes and signing in with a passkey
- [Single sign-on (OIDC)](docs/oidc.md) with providers that support the authorization code flow with PKCE (S256)
- [Error tracking with Sentry](docs/configuration.md#error-tracking-sentry): optional, off unless you set your own `SENTRY_DSN`
- [Off-site backups](docs/offsite-backups.md): automatic, encrypted copies in Google Drive, R2 (another account), Backblaze B2 or AWS S3
- [Running a public demo](docs/demo.md): a separate Worker where every visitor gets a throwaway business
- [Updating](docs/updating.md)
- [Size limits](docs/limits.md): the longest text and most lines a record can hold
- [Importing from FreshBooks](docs/importing-from-freshbooks.md), [importing from other invoicing apps](docs/importing-from-other-apps.md) and [FreshBooks feature parity](docs/freshbooks-parity.md)
- [Multiple businesses](docs/multiple-businesses.md): creating, switching, inviting existing logins
- [Connecting AI assistants (MCP)](docs/mcp.md) and [Command-line interface (CLI)](docs/cli.md)
- [Agreements](docs/agreements.md) · [Recurring invoices](docs/recurring-invoices.md) · [Recurring expenses](docs/recurring-expenses.md) · [Receipts](docs/receipts.md) · [AI categorization](docs/ai-categorization.md)
- [API architecture](docs/api-architecture.md) and [Contributing](CONTRIBUTING.md)
- [The project website](docs/website.md) (`website/`): deploying it and changing the demo link

Built with TanStack Start, Vite, Drizzle and SQLite on Cloudflare Workers.

## License

[MIT](LICENSE)
