# Command-line interface (CLI)

BosBooks includes a first-class CLI (`bosbooks` and `freshbos`) with full parity across every feature available in the web UI. Unlike the built-in [MCP server](mcp.md), which covers common read/write workflows for interactive chat assistants, the CLI talks directly to BosBooks's HTTP API and supports every screen and action in the app—including business profile & settings management, bank statement imports, transaction matching, bank reconciliations, receipt/PDF uploads and downloads, agreements, team administration, backups, webhooks, and multi-business switching.

Because it is a standard Unix-style CLI with structured output and stable exit codes, both humans and AI coding agents in code mode can compose it into repeatable shell scripts, CI pipelines, and end-to-end accounting automations.

## Running the CLI

From a checkout of this repository:

```sh
pnpm run cli -- --help
# or directly via the executable shim:
./bin/bosbooks.mjs --help
```

The package also exposes `bosbooks` and `freshbos` binaries in `package.json` (`bin`), so linking the package globally (`pnpm link --global`) makes `bosbooks` and `freshbos` available directly on your `PATH`.

## Authentication & Profiles

Configure a server URL and either a personal access token (recommended for scripts and bots) or a password sign-in:

```sh
# Option 1: Save a server URL and personal access token in ~/.config/bosbooks/config.json
bosbooks config set url https://books.example.com
bosbooks config set token YOUR_PERSONAL_ACCESS_TOKEN

# Option 2: Sign in with email/password (optionally minting a personal access token)
bosbooks auth login \
  --url https://books.example.com \
  --identifier owner@example.com \
  --password '...' \
  --mint-token "automation-cli"
```

Environment variables override saved profile values, and CLI flags override both:

| Flag               | Environment variable (alias)              | Purpose                                       |
| ------------------ | ----------------------------------------- | --------------------------------------------- |
| `--url`            | `BOSBOOKS_URL` (`FRESHBOS_URL`)           | BosBooks server base URL                      |
| `--token`          | `BOSBOOKS_TOKEN` (`FRESHBOS_TOKEN`)       | Personal access token or `ADMIN_SEED_TOKEN`   |
| `--cookie`         | `BOSBOOKS_COOKIE` (`FRESHBOS_COOKIE`)     | Session cookie                                |
| `--business`, `-b` | `BOSBOOKS_BUSINESS` (`FRESHBOS_BUSINESS`) | Business ID (`X-BosBooks-Business`)           |
| `--profile`, `-p`  | `BOSBOOKS_PROFILE` (`FRESHBOS_PROFILE`)   | Named profile in `config.json`                |
| `--format`, `-f`   | `BOSBOOKS_FORMAT` (`FRESHBOS_FORMAT`)     | `table`, `json`, `jsonl`, `csv`, `ids`, `raw` |

Manage multiple environments or businesses with named profiles:

```sh
bosbooks config set url https://staging.example.com --profile staging
bosbooks config use staging
bosbooks config list
```

## Output Formats & Scripting

When stdout is a TTY, output defaults to aligned `table` format. When piped to another program, output automatically switches to compact `json`.

- `--format table` — Human-readable aligned table (drops verbose `rawJson` blobs)
- `--format json` — Machine-readable JSON (`rawJson` stripped by default; pass `--include-raw` for full server payload)
- `--format jsonl` — One JSON object per line for streaming with `jq` or line-oriented tools
- `--format csv` — RFC 4180 CSV for spreadsheets and pipelines
- `--format ids` (or `-q` / `--quiet`) — One record ID per line for `xargs` and shell variables
- `--format raw` — Unmodified JSON response body
- `--fields a,b,c` — Project specific fields (supports dotted paths) across `table`, `json`, `jsonl`, and `csv`
- `--output <path>` / `-o` — Save binary outputs (PDFs, ZIPs, backups, receipts) to a file (or `-` for stdout)
- `--dry-run` — Preview the exact HTTP method, URL, redacted headers, and JSON body for any write without executing it

### Passing Request Bodies

All mutating commands accept typed CLI flags **and** composable JSON input:

- `--data '{"organization":"Acme Inc."}'` — inline JSON object
- `--data @invoice.json` or `--data-file invoice.json` — read JSON object from file
- `--data @-` — read JSON object from `stdin`
- `--set key=value` (repeatable) — set typed values (`true`, `false`, numbers, JSON arrays/objects) and nested dotted paths

```sh
# Create a client and capture its ID
CLIENT_ID=$(bosbooks clients create \
  --organization "Acme Inc." \
  --first-name Jane \
  --last-name Doe \
  --email billing@example.com \
  --currency USD \
  -q)

# Create, mark sent, and record a payment against an invoice
INV_ID=$(bosbooks invoices create \
  --client "$CLIENT_ID" \
  --invoice-number INV-2026-01 \
  --create-date 2026-01-31 \
  --due-date 2026-01-31 \
  --currency USD \
  --lines '[{"name":"Advisory","qty":1,"unitCost":2500}]' \
  -q)

bosbooks invoices mark-sent "$INV_ID"
bosbooks payments create --invoice "$INV_ID" --amount 2500 --date 2026-02-01 --type "Bank Transfer"

# Download the PDF and run a P&L report as CSV
bosbooks invoices pdf "$INV_ID" --output ./INV-2026-01.pdf
bosbooks reports run profit-loss --start 2026-01-01 --end 2026-12-31 --currency USD --format csv
```

### End-to-End Bank Reconciliation & Uploads (Capabilities Beyond MCP)

```sh
# Update business profile and default invoice terms
bosbooks business update-profile --name "Acme Advisory" --currency USD --country "United States"
bosbooks settings set invoices --set defaultTerms="Net 15"

# Upload a receipt and link it to an expense
FILE_ID=$(bosbooks files upload ./receipt.pdf --purpose receipt -q)
bosbooks expenses create --vendor "Cloud Host" --amount 49.00 --date 2026-01-15 --receipt-file "$FILE_ID"

# Import a bank statement, match transactions, and complete reconciliation
bosbooks banking import-statement ./statement.csv --connection bank-1
bosbooks banking transactions match-candidates tx-1
bosbooks banking transactions match tx-1 --type payment --target-id 1

REC_ID=$(bosbooks banking reconciliations start \
  --connection bank-1 \
  --statement-end 2026-01-31 \
  --ending-balance 2451.00 \
  -q)
bosbooks banking reconciliations clear "$REC_ID" --tx tx-1 --cleared
bosbooks banking reconciliations finish "$REC_ID"
```

## Discovering Commands

Every group, subgroup, and command provides `--help` with options, arguments, examples, and the underlying API endpoint(s):

```sh
bosbooks --help
bosbooks banking --help
bosbooks banking reconciliations start --help
```

For AI agents and tooling, `bosbooks commands --format json` outputs the complete machine-readable command catalog (every command path, option schema, mutating flag, and API endpoint).

## Exit Codes

| Code | Meaning                                                                             |
| ---- | ----------------------------------------------------------------------------------- |
| `0`  | Success                                                                             |
| `1`  | Server or unexpected error (`5xx`)                                                  |
| `2`  | CLI usage or validation error (`400` / `422`)                                       |
| `3`  | Authentication required or rejected (`401`)                                         |
| `4`  | Permission denied (`403`)                                                           |
| `5`  | Resource not found (`404`)                                                          |
| `6`  | Conflict / precondition failed (`409`, e.g. edit conflict or draft invoice payment) |
| `7`  | Rate limit exceeded (`429`)                                                         |
| `8`  | Network / connection error                                                          |

## Parity Guarantee

Every CLI command declares the exact API endpoint(s) it covers. `src/cli/parity.test.ts` walks `src/routes/api/**/*.ts` in CI and verifies that every user-facing API route and HTTP method has a corresponding CLI command, so the CLI and web UI do not drift apart as new features are added.
