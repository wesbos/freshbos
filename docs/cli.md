# BosBooks CLI

The `bosbooks` (alias `freshbos`) CLI provides full command-line parity with the BosBooks web app across every resource, workflow, report, banking/reconciliation operation, e-sign agreement, backup, and admin endpoint.

It is built for both humans and coding agents / automation scripts:

- **Fast startup**: prebuilt single-file Node ESM bundle (`dist/cli.mjs`) runs in-process with zero server imports.
- **Multiple output formats**: `--format table | json | jsonl | csv | ids | raw` (defaults to `table` on a TTY and compact `json` when piped).
- **Compact by default**: duplicated `rawJson` blobs and page extras (such as `recent` on `invoices list`) are left out unless `--include-raw` is passed, and so are list columns whose name ends in `Json`; `--fields a,b,c` prints only the fields you need.
- **Script-safe**: stable exit codes (`0`..`8`), pure JSON errors on stderr when piped, clean `EPIPE` handling for `| head`, bounded retries on transient `GET` errors, request `--timeout`, and `--dry-run` with secret redaction.
- **Self-discoverable**: `bosbooks commands [group] --format json` outputs a machine-readable catalog of commands, arguments, flags, and API endpoints.

## Quick start

```bash
# Build the standalone CLI bundle once (also runs automatically during `pnpm run build`)
pnpm run build:cli

# Point at your BosBooks instance
bosbooks config set url https://books.example.com

# Recommended: sign in via stdin or interactive TTY prompt and mint a personal access token
# (keeps passwords out of shell history and argv; logs out the temporary session automatically)
printf '%s\n' "$BOSBOOKS_PASSWORD" | bosbooks auth login \
  --identifier owner@example.com \
  --password-stdin \
  --mint-token "cli-agent"

# Or save an existing personal access token from stdin
printf '%s\n' "$BOSBOOKS_TOKEN" | bosbooks config set token -

# Verify configuration, server health, and auth in one command
bosbooks doctor
```

> **Security note**: Avoid passing passwords or tokens directly on the command line (`--password`, `--token`) in shared or logged environments. Prefer `BOSBOOKS_TOKEN` in the environment, `--token-stdin`, `--password-stdin`, `config set token -`, interactive TTY prompts, or `--data @-`.

`auth tokens create` prints the new token in every format, because the server shows it only once. With `-q`, it prints only the token. `auth login --mint-token <name> --no-save -q` does the same:

```bash
TOKEN=$(printf '%s\n' "$BOSBOOKS_PASSWORD" | bosbooks auth login \
  --identifier owner@example.com --password-stdin --mint-token "ci" --no-save -q)
```

The server shows some other values only once too. These commands print them in every format:

- `webhooks create` prints the signing `secret`. With `-q`, it prints the webhook ID and says on stderr that the secret was not shown.
- `webhooks roll-secret` prints the new secret. With `-q`, it prints only the secret.
- `team create` and `team invite` print the `inviteUrl` if the server returns one, and `emailSent`. With `-q`, `team create` prints the member's ID and `team invite` prints only the link.

Saved credentials are stored in `~/.config/bosbooks/config.json` with atomic `0600` file permissions and are bound strictly to the profile's URL origin (passing `--url` to another host never sends your saved profile token there). Cleartext `http://` is permitted only for loopback addresses (`localhost`, `127.0.0.1`, `[::1]`) unless `--allow-insecure-http` (or `BOSBOOKS_ALLOW_INSECURE_HTTP=1`) is explicitly set.

### Two-factor sign-in

If the account uses two-factor sign-in, pass a code from the authenticator app, or a backup code, with `--otp`. On a terminal, the CLI asks for the code.

```bash
printf '%s\n' "$BOSBOOKS_PASSWORD" | bosbooks auth login \
  --identifier owner@example.com --password-stdin --otp 123456 --mint-token "cli-agent"
```

Without a code, `auth login` exits with code `3` and does not change the saved profile. You can also create a token in the web app and pipe it to `bosbooks config set token -`.

### Check and end a sign-in

`bosbooks doctor` checks the URL, the server's health and the sign-in. It exits with `0` only when it prints `ok: true`:

- `2`: the server URL is missing or not valid.
- `8`: the health check failed.
- `3`: the server rejected the token or cookie.

A healthy server with no saved credentials is `ok: true`.

`bosbooks auth login --no-save` without `--mint-token` only checks the password: it signs the session out again.

`bosbooks auth logout` ends the session cookie that it sends, then clears that cookie from the profile. It does not revoke tokens:

- To remove a saved token from this computer, run `bosbooks config unset token`.
- To revoke a token on the server, sign in with `bosbooks auth login`, then run `bosbooks auth tokens list` and `bosbooks auth tokens revoke <tokenId>`.

### Download a backup

A backup download needs a signed-in session of the account owner, not a token. Sign in without `--mint-token` first. Each grant works for one download.

```bash
GRANT=$(printf '%s\n' "$BOSBOOKS_PASSWORD" | bosbooks backups authorize --password-stdin -q)
bosbooks backups download --grant="$GRANT" -o backup.sql
```

`backups authorize` makes a download grant. With `-q`, it prints only the grant. Pass `--purpose restore` for a restore, and `--otp` if the account uses two-factor sign-in.

## Global flags

| Flag                    | Env var                          | Description                                                                                         |
| ----------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------- |
| `--url <url>`           | `BOSBOOKS_URL`                   | BosBooks server URL                                                                                 |
| `--token <token>`       | `BOSBOOKS_TOKEN`                 | Bearer personal access token or `ADMIN_SEED_TOKEN`                                                  |
| `--token-stdin`         | —                                | Read Bearer token from stdin                                                                        |
| `--cookie <cookie>`     | `BOSBOOKS_COOKIE`                | Session cookie header value                                                                         |
| `-b, --business <id>`   | `BOSBOOKS_BUSINESS`              | Business ID (`X-BosBooks-Business` header)                                                          |
| `-p, --profile <name>`  | `BOSBOOKS_PROFILE`               | Named profile in `~/.config/bosbooks/config.json`                                                   |
| `-f, --format <fmt>`    | `BOSBOOKS_FORMAT`                | `table`, `json`, `jsonl`, `csv`, `ids`, or `raw`                                                    |
| `--fields <a,b,c>`      | —                                | Print only these fields of a list or record (dotted paths work: `fees.0.amount`)                    |
| `--include-raw`         | —                                | Keep `rawJson` payloads, page extras such as `recent`, and `...Json` list columns                   |
| `-q, --quiet`           | —                                | Print IDs only (equivalent to `--format ids`)                                                       |
| `--dry-run`             | —                                | Print redacted HTTP request without executing writes                                                |
| `-o, --output <path>`   | —                                | Save the output to a file (`-` for stdout) in a folder that exists                                  |
| `-d, --data <json>`     | —                                | Request body JSON string, `@file.json`, or `@-` (stdin)                                             |
| `--data-file <path>`    | —                                | Read JSON request body from file                                                                    |
| `-s, --set <k=v>`       | —                                | Set a body field (dotted paths, array indices like `lines.0.unitCost=5`, JSON literals; repeatable) |
| `--timeout <ms>`        | `BOSBOOKS_TIMEOUT`               | Limit per API call in ms (default `30000`; `300000` for file transfers and backups)                 |
| `--no-retry`            | —                                | Do not retry `GET` requests                                                                         |
| `--allow-insecure-http` | `BOSBOOKS_ALLOW_INSECURE_HTTP=1` | Allow non-loopback `http://`                                                                        |
| `--verbose`             | —                                | Log redacted HTTP method, URL, and status to stderr                                                 |

A blank value for a global flag is an error (exit code `2`), so an unset shell variable can't send a change to the wrong business or server. A blank environment variable counts as unset.

A flag in the place of a value is an error too. For example, `-o $FILE --dry-run` with an unset `FILE` exits with code `2` and sends nothing. If a value starts with `-`, write it with `=`: `--description="-stock item"`. A single `-`, `@-` and negative numbers work without `=`.

### Save the output to a file

`-o` works with every command that prints data, in any format. The CLI checks the path before it sends a request. If the folder does not exist or is not writable, or if the path is a folder, the CLI exits with code `2` and changes nothing.

If the file can't be saved after a change (for example, the disk is full), the CLI prints the result to stdout, says on stderr that the change was made, and exits with code `1`. Don't run the command again.

Files are written in one step with `0600` permissions. `-o /dev/stdout` is the same as `-o -`.

### Timeouts and retries

`--timeout` is one limit for each API call. It covers every attempt, the waits between attempts and the response body. A command that makes several calls applies the limit to each one.

The CLI tries a `GET` request up to three times after:

- HTTP `429`, `502`, `503` or `504`
- a connection that times out, resets or closes before the response starts

It does not retry a refused connection, a failed DNS lookup or a response that stops part-way.

If the server sends `Retry-After`, the CLI waits at least that long. If the wait would pass the time limit, the CLI stops and reports the last error. `POST`, `PUT`, `PATCH` and `DELETE` requests are sent once and never retried.

If one of those requests times out, its connection drops or a gateway answers `504` or `524`, the server may still have done the work. The error then ends with `The change may have been made. Check before you retry.` Commands that only read, such as `expenses duplicates check` and `expenses mileage preview`, never say this.

If the answer is not JSON, for example the sign-in page of a proxy, the command fails and asks `Is this a BosBooks server?` `bosbooks api request` prints such an answer as `text`.

Legacy `FRESHBOS_*` environment variables are also accepted as fallbacks.

## Lists, filters and fields

These rules hold for every list command:

- A list returns 30 rows unless you ask for more. When more rows match, one line on stderr says so: `Showing 30 of 94. Use --all for every row.`
- `--limit` sets the number of rows, with no upper limit. `--offset` skips rows. `--page` and `--page-size` do the same by page.
- `--all` returns every matching row, with the same fields as the normal list. It can't be used with the paging flags. If the CLI sees that rows changed while it read them, it starts again once, then fails with exit code `6`.
- Short fixed lists, such as `team list` and `webhooks list`, have no paging flags and always return everything.
- Each list accepts only the filters that work on its records. `resources list <resource>` accepts every filter, but a filter on a field that the records don't have matches nothing or is ignored.
- `--status` takes one status, not a comma-separated list.
- A list leaves out columns whose name ends in `Json`, such as `contactsJson` and `outstandingBalanceJson`. To get one, name it in `--fields`, or pass `--include-raw`. `get` always shows them.
- `payments list --client <id>` and `--invoice <id>` match that exact ID. `--client-or-invoice <text>` searches names and numbers.
- Field names are camelCase in every format. `--fields` gives the same values in `table`, `csv` and `json`. A name that is in no row gets one warning on stderr.
- On a single record, `--fields` also finds fields outside the record itself, such as `version`, and prints nothing else.
- `clients statement` prints rows in one currency in `table`, `csv` and `jsonl`. If the client has other currencies, stderr names them. Use `--currency` to see each one.

## Dates

A date flag takes a real calendar date as `YYYY-MM-DD`. Any other value, such as `2026-02-30`, is an error (exit code `2`).

## Blank values

A flag with a blank value is an error (exit code `2`), so an unset shell variable can't widen a list or change a record by accident.

`--set`, `--data` and `--data-file` work only on commands that send a JSON body. Reads, uploads and deletes refuse them with exit code 2, so that a value is never ignored. `--fields` is refused in the same way with `-q`, `--format ids`, `--format raw` and file downloads.

Some `update` flags accept `""` to clear a field, for example `bosbooks invoices update 12 --notes ""`. The help text marks each one with `("" clears it)`, and `bosbooks commands --format json` marks it with `clearable`. For any other field, send the blank value in the request body with `--set field=`. The server decides if it can clear that field.

`payments create --expected-outstanding` needs an invoice, because it checks that invoice's balance.

## Reports

- `bosbooks reports types` lists the reports. Each report accepts only the filters it reads. Any other filter is an error.
- `table` and `csv` use the column headings of the report page. `json` holds the full report.
- `reports run audit-log` returns up to 1000 entries. When older entries exist, stderr shows the `--cursor` value for the next page.

## Common workflows

### Clients, invoices, and PDF downloads

```bash
# Create a client and capture its ID
CLIENT_ID=$(bosbooks clients create \
  --organization "Acme Corp" \
  --email billing@example.com \
  --currency USD -q)

# Create a draft invoice and download its binary PDF
INV_ID=$(bosbooks invoices create \
  --client "$CLIENT_ID" \
  --create-date 2026-04-01 \
  --due-date 2026-05-01 \
  --currency USD \
  --lines '[{"name":"Consulting","qty":1,"unitCost":2500}]' -q)

bosbooks invoices pdf "$INV_ID" -o invoice.pdf

# List every draft invoice of the client as CSV
bosbooks invoices list --client "$CLIENT_ID" --status draft --all --format csv

# Mark the invoice as sent (no email goes out)
bosbooks invoices mark-sent "$INV_ID"

# Record a payment with an optimistic balance guard so retries cannot double-pay
PAYMENT_ID=$(bosbooks payments create \
  --invoice "$INV_ID" \
  --amount 2500 \
  --expected-outstanding 2500 \
  --date 2026-04-15 \
  --type "Bank Transfer" \
  --no-send-notification -q)
```

### Expenses with 1-step receipt upload

```bash
# Upload a local receipt and record the expense in one command
bosbooks expenses create \
  --vendor "Cloud Host" \
  --amount 49.00 \
  --date 2026-04-10 \
  --currency USD \
  --receipt ./receipt.pdf
```

If the server refuses the expense, the CLI removes the uploaded receipt.

### Banking and bank reconciliation

```bash
# Add the bank account
BANK_CONN_ID=$(bosbooks banking connections create \
  --institution "Example Bank" \
  --account-name "Checking" \
  --currency USD -q)

# Record a bank deposit (--in) or outflow (--out) without worrying about internal sign conventions
TX_ID=$(bosbooks banking transactions create \
  --connection "$BANK_CONN_ID" \
  --date 2026-04-15 \
  --in 2500 \
  --currency USD \
  --description "ACME WIRE" -q)

# Match the deposit to the payment recorded above and complete a reconciliation
bosbooks banking transactions match "$TX_ID" --type payment --target-id "$PAYMENT_ID"
REC_ID=$(bosbooks banking reconciliations start \
  --connection "$BANK_CONN_ID" \
  --statement-end 2026-04-30 \
  --ending-balance 2500 -q)
bosbooks banking reconciliations clear "$REC_ID" --tx "$TX_ID"
bosbooks banking reconciliations finish "$REC_ID"
```

### Reports, discovery, and shell completion

```bash
# Run Profit & Loss with % of Income
bosbooks reports run profit-loss --start 2026-01-01 --end 2026-12-31 --percent-of-income

# Discover commands for a single group (compact JSON for AI agents)
bosbooks commands invoices --format json

# Enable shell tab-completion (bash, zsh, or fish)
eval "$(bosbooks completion zsh)"
```

## Exit codes

| Code | Meaning                                                                       |
| ---- | ----------------------------------------------------------------------------- |
| `0`  | Success                                                                       |
| `1`  | Server or unexpected error                                                    |
| `2`  | Invalid arguments or validation error (HTTP `400`/`422`)                      |
| `3`  | Authentication required or rejected (HTTP `401`)                              |
| `4`  | Permission denied (HTTP `403`)                                                |
| `5`  | Resource not found (HTTP `404`)                                               |
| `6`  | Conflict / precondition failed (HTTP `409`) or file exists without `--output` |
| `7`  | Rate limit exceeded (HTTP `429`)                                              |
| `8`  | Network error, timeout, or refused redirect                                   |
