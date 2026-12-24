import { LONG_OPERATION_TIMEOUT_MS } from "../client";
import type { CommandGroup, OptionSpec } from "../types";
import { CliError, ExitCode } from "../types";
import { endpointCommand, multipartUploadCommand, resourceCrudCommands } from "./crud";

const BANK_TX_LIST_OPTIONS: readonly OptionSpec[] = [
  {
    name: "connection",
    type: "string",
    description:
      "Bank connection sourceId (required to list transactions; omit to fetch per-connection counts)",
  },
  { name: "query", alias: "Q", type: "string", description: "Free-text search filter (q)" },
  {
    name: "page",
    type: "number",
    description: "1-indexed page number (converted to offset/limit)",
  },
  { name: "page-size", type: "number", description: "Rows per page" },
  { name: "limit", type: "number", description: "Maximum number of rows" },
  { name: "offset", type: "number", description: "Row offset" },
];

const BANK_TX_LIST_QUERY_MAP: Record<string, string> = {
  connection: "connection",
  query: "q",
  limit: "limit",
  offset: "offset",
};

export const bankingGroup: CommandGroup = {
  name: "banking",
  aliases: ["bank"],
  summary:
    "Manage bank connections, statement imports, transaction matching, transfers and bank reconciliations",
  commands: [
    multipartUploadCommand({
      name: "import-statement",
      summary: "Import a CSV/OFX bank statement file into a bank account",
      path: "/api/banking/import-statement",
      options: [
        { name: "connection", type: "string", description: "Bank connection sourceId" },
        { name: "format", type: "string", description: "Statement format (csv, ofx, qfx)" },
        {
          name: "institution",
          type: "string",
          description: "Institution name (when creating connection)",
        },
        { name: "account-name", type: "string", description: "Account display name" },
        {
          name: "currency",
          type: "string",
          description: "Default 3-letter currency code (defaultCurrency)",
        },
        {
          name: "auto-expenses",
          type: "boolean",
          description:
            "Auto-convert outflows to expenses (pass --no-auto-expenses to import bank lines only)",
        },
        { name: "amount-sign", type: "string", description: "Amount sign convention" },
        {
          name: "import-from",
          type: "string",
          description: "Only import transactions on/after YYYY-MM-DD",
        },
        {
          name: "import-duplicates",
          type: "boolean",
          description: "Import rows flagged as possible duplicates",
        },
      ],
      extraFieldsMap: {
        connection: "bankConnectionSourceId",
        format: "format",
        institution: "institutionName",
        "account-name": "accountName",
        currency: "defaultCurrency",
        "auto-expenses": "autoConvertExpenses",
        "amount-sign": "amountSign",
        "import-from": "importFrom",
        "import-duplicates": "importPossibleDuplicates",
      },
    }),
    multipartUploadCommand({
      name: "parse-preview",
      summary: "Preview parsed rows of a CSV/OFX bank statement without importing",
      path: "/api/banking/parse-preview",
    }),
    endpointCommand({
      name: "transfer-suggestions",
      summary: "List suggested inter-account transfers across bank transactions",
      method: "GET",
      path: "/api/banking/transfer-suggestions",
      options: [
        { name: "connection", type: "string", description: "Filter by bankConnectionSourceId" },
      ],
      queryMap: { connection: "bankConnectionSourceId" },
    }),
  ],
  subgroups: [
    {
      name: "connections",
      summary: "Manage manual and live bank/credit-card connections",
      commands: [
        ...resourceCrudCommands({
          resource: "bankConnections",
          singular: "bank connection",
          plural: "bank connections",
          columns: [
            "sourceId",
            "institutionName",
            "accountName",
            "accountMask",
            "accountType",
            "currencyCode",
            "balance",
            "status",
          ],
          createOptions: [
            { name: "institution", type: "string", description: "Institution / bank name" },
            { name: "account-name", type: "string", description: "Account display name" },
            { name: "mask", type: "string", description: "Last 4 digits / account mask" },
            {
              name: "account-type",
              type: "string",
              description: "Account type (checking, savings, credit, etc.)",
            },
            { name: "currency", type: "string", description: "3-letter currency code" },
            { name: "balance", type: "number", description: "Optional current balance" },
            { name: "status", type: "string", description: "Connection status (e.g. manual)" },
          ],
          createOptionMap: {
            institution: "institutionName",
            "account-name": "accountName",
            mask: "accountMask",
            "account-type": "accountType",
            currency: "currencyCode",
            balance: "balance",
            status: "status",
          },
        }).filter((c) => !["get", "delete"].includes(c.name)),
        endpointCommand({
          name: "get",
          summary: "Get bank connection details and removal plan",
          method: "GET",
          path: "/api/banking/connections/:sourceId",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
        }),
        endpointCommand({
          name: "delete",
          summary: "Delete a bank connection",
          method: "DELETE",
          path: "/api/banking/connections/:sourceId",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
        }),
        endpointCommand({
          name: "disconnect",
          summary: "Disconnect a live feed while keeping historical transactions",
          method: "POST",
          path: "/api/banking/connections/:sourceId/disconnect",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "sync",
          summary: "Sync latest transactions from a live bank connection",
          method: "POST",
          path: "/api/banking/connections/:sourceId/sync",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
          options: [
            { name: "reconnect", type: "boolean", description: "Reconnect a broken feed first" },
            { name: "import-from", type: "string", description: "Start date (YYYY-MM-DD)" },
          ],
          bodyMap: { reconnect: "reconnect", "import-from": "importFrom" },
          sendEmptyObject: true,
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        }),
        endpointCommand({
          name: "ledger-account",
          summary: "Create or assign the chart-of-accounts ledger account for a bank connection",
          method: "POST",
          path: "/api/banking/connections/:sourceId/ledger-account",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "accounts",
          summary: "List bank accounts available on a Plaid login",
          method: "GET",
          path: "/api/banking/connections/:sourceId/accounts",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
        }),
        endpointCommand({
          name: "add-accounts",
          summary: "Add selected accounts from a Plaid login",
          method: "POST",
          path: "/api/banking/connections/:sourceId/accounts",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
        }),
        endpointCommand({
          name: "new-accounts",
          summary: "Discover newly added accounts on an existing Plaid login",
          method: "POST",
          path: "/api/banking/connections/:sourceId/new-accounts",
          args: [{ name: "sourceId", description: "Bank connection sourceId", required: true }],
          sendEmptyObject: true,
        }),
      ],
    },
    {
      name: "plaid",
      summary: "Connect bank feeds via Plaid",
      commands: [
        endpointCommand({
          name: "link-token",
          summary: "Create a Plaid Link token",
          method: "POST",
          path: "/api/banking/plaid/link-token",
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "exchange",
          summary: "Exchange a Plaid public_token for connected accounts",
          method: "POST",
          path: "/api/banking/plaid/exchange",
        }),
        endpointCommand({
          name: "sandbox-connect",
          summary: "Connect a Plaid sandbox test institution",
          method: "POST",
          path: "/api/banking/plaid/sandbox-connect",
          sendEmptyObject: true,
        }),
      ],
    },
    {
      name: "simplefin",
      summary: "Connect bank feeds via SimpleFIN Bridge",
      commands: [
        endpointCommand({
          name: "connect",
          summary:
            "Connect a SimpleFIN setup token or access URL (prefer --data @- for credentials)",
          method: "POST",
          path: "/api/banking/simplefin/connect",
          options: [
            { name: "setup-token", type: "string", description: "SimpleFIN base64 setup token" },
            { name: "access-url", type: "string", description: "SimpleFIN access URL" },
            { name: "import-from", type: "string", description: "Start date (YYYY-MM-DD)" },
          ],
          bodyMap: {
            "setup-token": "setupToken",
            "access-url": "accessUrl",
            "import-from": "importFrom",
          },
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        }),
      ],
    },
    {
      name: "transactions",
      aliases: ["tx"],
      summary: "List, create, match, unmatch, categorize and convert bank statement transactions",
      commands: [
        ...resourceCrudCommands({
          resource: "bankTransactions",
          singular: "bank transaction",
          plural: "bank transactions",
          listPath: "/api/banking/transactions/list",
          listOptions: BANK_TX_LIST_OPTIONS,
          listQueryMap: BANK_TX_LIST_QUERY_MAP,
          columns: [
            "sourceId",
            "date",
            "merchant",
            "description",
            "currencyCode",
            "amount",
            "status",
          ],
          createOptions: [
            { name: "connection", type: "string", description: "Bank connection sourceId" },
            { name: "date", type: "string", description: "Transaction date (YYYY-MM-DD)" },
            {
              name: "in",
              type: "number",
              description:
                "Money IN / deposit amount (positive number; stored as negative per BosBooks convention)",
            },
            {
              name: "out",
              type: "number",
              description: "Money OUT / withdrawal amount (positive number; stored as positive)",
            },
            {
              name: "amount",
              type: "number",
              description:
                "Raw signed amount (negative = money in/deposit, positive = money out/expense)",
            },
            { name: "currency", type: "string", description: "3-letter currency code" },
            { name: "merchant", type: "string", description: "Merchant / counterparty" },
            { name: "description", type: "string", description: "Statement line description" },
          ],
          createOptionMap: {
            connection: "bankConnectionSourceId",
            date: "date",
            amount: "amount",
            currency: "currencyCode",
            merchant: "merchant",
            description: "description",
          },
          createTransform(ctx, body) {
            const hasIn = ctx.explicitOptions.has("in");
            const hasOut = ctx.explicitOptions.has("out");
            const hasAmount = ctx.explicitOptions.has("amount");
            const count = Number(hasIn) + Number(hasOut) + Number(hasAmount);
            if (count > 1) {
              throw new CliError(
                "Pass only one of --in, --out, or --amount when creating a bank transaction",
                ExitCode.USAGE,
              );
            }
            if (hasIn) {
              body.amount = -Math.abs(Number(ctx.options.in));
            } else if (hasOut) {
              body.amount = Math.abs(Number(ctx.options.out));
            }
            return body;
          },
        }),
        endpointCommand({
          name: "match-candidates",
          summary: "Find matching payments, expenses, bills or transfers for a bank transaction",
          method: "GET",
          path: "/api/banking/transactions/:transactionId/match",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
          options: [
            {
              name: "several",
              type: "string",
              description: "Pass '1' to include records of any amount for split matching",
            },
            { name: "query", alias: "Q", type: "string", description: "Search filter (q)" },
          ],
          queryMap: { several: "several", query: "q" },
        }),
        endpointCommand({
          name: "match",
          summary:
            "Match a bank transaction to a payment, expense, bill payment, other income, transfer or equity",
          method: "POST",
          path: "/api/banking/transactions/:transactionId/match",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
          options: [
            {
              name: "type",
              type: "string",
              description:
                "Match type (e.g. payment, expense, other_income, bill_payment, transfer, owner_equity)",
            },
            { name: "target-id", type: "string", description: "Target record sourceId" },
            {
              name: "category",
              type: "string",
              description: "Expense category sourceId (for expense refunds)",
            },
          ],
          bodyMap: { type: "type", "target-id": "sourceId", category: "categorySourceId" },
          examples: ["bosbooks banking transactions match tx-123 --type payment --target-id 1"],
        }),
        endpointCommand({
          name: "match-several",
          summary: "Match one bank transaction across multiple records (split match)",
          method: "POST",
          path: "/api/banking/transactions/:transactionId/match-several",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
          options: [
            {
              name: "matches",
              type: "json",
              description:
                'JSON array of match targets (e.g. \'[{"type":"payment","sourceId":"1"}]\')',
            },
          ],
          bodyMap: { matches: "matches" },
        }),
        endpointCommand({
          name: "unmatch",
          summary: "Remove an existing match from a bank transaction",
          method: "POST",
          path: "/api/banking/transactions/:transactionId/unmatch",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "suggest-expense",
          summary: "Suggest expense fields for an unmatched bank transaction",
          method: "GET",
          path: "/api/banking/transactions/:transactionId/create-expense",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
        }),
        endpointCommand({
          name: "create-expense",
          summary: "Create and match an expense directly from a bank transaction",
          method: "POST",
          path: "/api/banking/transactions/:transactionId/create-expense",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
          options: [
            { name: "vendor", type: "string", description: "Vendor name" },
            { name: "category", type: "string", description: "Expense category sourceId" },
            { name: "notes", type: "string", description: "Expense notes" },
            { name: "client", type: "string", description: "Client sourceId (when billable)" },
            { name: "billable", type: "boolean", description: "Mark expense billable" },
          ],
          bodyMap: {
            vendor: "vendor",
            category: "categorySourceId",
            notes: "notes",
            client: "clientSourceId",
            billable: "billable",
          },
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "create-income",
          summary: "Create and match an other-income entry directly from a bank transaction",
          method: "POST",
          path: "/api/banking/transactions/:transactionId/create-income",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
          options: [
            { name: "source", type: "string", description: "Income source / payer" },
            { name: "category", type: "string", description: "Income category name" },
            { name: "note", type: "string", description: "Notes" },
          ],
          bodyMap: { source: "source", category: "categoryName", note: "note" },
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "transfer",
          summary: "Mark a bank transaction as an inter-account transfer",
          method: "POST",
          path: "/api/banking/transactions/:transactionId/transfer",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
          options: [
            {
              name: "counterpart",
              type: "string",
              description: "Counterpart bank transaction sourceId",
            },
            {
              name: "account",
              type: "string",
              description: "Destination / counterpart ledger account sourceId",
            },
          ],
          bodyMap: {
            counterpart: "counterpartTransactionSourceId",
            account: "counterpartAccountSourceId",
          },
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "ai-category",
          summary: "Get an AI expense category suggestion for a bank transaction",
          method: "GET",
          path: "/api/banking/transactions/:transactionId/ai-category",
          args: [
            { name: "transactionId", description: "Bank transaction sourceId", required: true },
          ],
        }),
      ],
    },
    {
      name: "reconciliations",
      aliases: ["reconcile"],
      summary: "Start, clear, finish, undo and manage bank statement reconciliations",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List bank reconciliations",
          method: "GET",
          path: "/api/banking/reconciliations",
          columns: [
            "sourceId",
            "bankConnectionSourceId",
            "statementEndDate",
            "openingBalance",
            "endingBalance",
            "currencyCode",
            "status",
          ],
        }),
        endpointCommand({
          name: "get",
          summary: "Get a bank reconciliation with cleared and uncleared items",
          method: "GET",
          path: "/api/banking/reconciliations/:sourceId",
          args: [{ name: "sourceId", description: "Reconciliation sourceId", required: true }],
        }),
        endpointCommand({
          name: "start",
          summary: "Start a new bank reconciliation for a statement period",
          method: "POST",
          path: "/api/banking/reconciliations",
          options: [
            { name: "connection", type: "string", description: "Bank connection sourceId" },
            {
              name: "statement-end",
              type: "string",
              description: "Statement end date (YYYY-MM-DD)",
            },
            { name: "ending-balance", type: "number", description: "Statement ending balance" },
            {
              name: "statement-start",
              type: "string",
              description: "Optional statement start date (YYYY-MM-DD)",
            },
            { name: "opening-balance", type: "number", description: "Optional opening balance" },
          ],
          bodyMap: {
            connection: "bankConnectionSourceId",
            "statement-end": "statementEndDate",
            "ending-balance": "endingBalance",
            "statement-start": "statementStartDate",
            "opening-balance": "openingBalance",
          },
        }),
        endpointCommand({
          name: "update",
          summary: "Update statement dates or balances on an in-progress reconciliation",
          method: "PATCH",
          path: "/api/banking/reconciliations/:sourceId",
          args: [{ name: "sourceId", description: "Reconciliation sourceId", required: true }],
          options: [
            {
              name: "statement-end",
              type: "string",
              description: "Statement end date (YYYY-MM-DD)",
            },
            { name: "ending-balance", type: "number", description: "Statement ending balance" },
            { name: "opening-balance", type: "number", description: "Opening balance" },
            {
              name: "statement-start",
              type: "string",
              description: "Statement start date (YYYY-MM-DD)",
            },
          ],
          bodyMap: {
            "statement-end": "statementEndDate",
            "ending-balance": "endingBalance",
            "opening-balance": "openingBalance",
            "statement-start": "statementStartDate",
          },
        }),
        endpointCommand({
          name: "clear",
          summary: "Mark bank transactions cleared or uncleared inside a reconciliation",
          method: "POST",
          path: "/api/banking/reconciliations/:sourceId/clear",
          args: [{ name: "sourceId", description: "Reconciliation sourceId", required: true }],
          options: [
            { name: "tx", type: "array", description: "Bank transaction sourceId (repeatable)" },
            {
              name: "cleared",
              type: "boolean",
              description: "Set cleared true/false (defaults to true unless set in --data)",
            },
          ],
          bodyMap: { tx: "transactionSourceIds", cleared: "cleared" },
          bodyTransform(_ctx, body) {
            if (body.cleared === undefined) body.cleared = true;
            return body;
          },
        }),
        endpointCommand({
          name: "finish",
          summary: "Complete a balanced bank reconciliation",
          method: "POST",
          path: "/api/banking/reconciliations/:sourceId/finish",
          args: [{ name: "sourceId", description: "Reconciliation sourceId", required: true }],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "undo",
          summary: "Reopen / undo a completed bank reconciliation",
          method: "POST",
          path: "/api/banking/reconciliations/:sourceId/undo",
          args: [{ name: "sourceId", description: "Reconciliation sourceId", required: true }],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "delete",
          summary: "Delete an in-progress bank reconciliation",
          method: "DELETE",
          path: "/api/banking/reconciliations/:sourceId",
          args: [{ name: "sourceId", description: "Reconciliation sourceId", required: true }],
        }),
      ],
    },
  ],
};
