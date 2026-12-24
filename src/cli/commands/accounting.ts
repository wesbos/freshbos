import type { CommandGroup } from "../types";
import { resourceCrudCommands } from "./crud";

export const accountingGroup: CommandGroup = {
  name: "accounting",
  aliases: ["ledger"],
  summary: "Manage Chart of Accounts, sub-accounts and manual double-entry journal entries",
  commands: [],
  subgroups: [
    {
      name: "accounts",
      summary: "Manage Chart of Accounts ledger accounts",
      commands: resourceCrudCommands({
        resource: "journalEntryAccounts",
        singular: "ledger account",
        plural: "ledger accounts",
        columns: ["sourceId", "accountNumber", "name", "accountType", "currencyCode", "balance"],
        createOptions: [
          { name: "name", type: "string", description: "Account name" },
          { name: "number", type: "string", description: "Account number" },
          {
            name: "type",
            type: "string",
            description: "Account type (asset, liability, equity, income, expense)",
          },
          { name: "currency", type: "string", description: "Currency code" },
        ],
        createOptionMap: {
          name: "name",
          number: "accountNumber",
          type: "accountType",
          currency: "currencyCode",
        },
        includeHistory: true,
      }),
    },
    {
      name: "sub-accounts",
      summary: "Manage Chart of Accounts sub-accounts",
      commands: resourceCrudCommands({
        resource: "journalEntrySubAccounts",
        singular: "sub-account",
        plural: "sub-accounts",
        columns: [
          "sourceId",
          "parentAccountSourceId",
          "subAccountNumber",
          "name",
          "accountType",
          "currencyCode",
          "balance",
        ],
        createOptions: [
          { name: "parent", type: "string", description: "Parent account sourceId" },
          { name: "name", type: "string", description: "Sub-account name" },
          { name: "number", type: "string", description: "Sub-account number" },
          { name: "currency", type: "string", description: "Currency code" },
        ],
        createOptionMap: {
          parent: "parentAccountSourceId",
          name: "name",
          number: "subAccountNumber",
          currency: "currencyCode",
        },
      }),
    },
    {
      name: "journal-entries",
      aliases: ["je"],
      summary: "Create and manage manual double-entry journal entries",
      commands: resourceCrudCommands({
        resource: "manualJournalEntries",
        singular: "manual journal entry",
        plural: "manual journal entries",
        columns: ["sourceId", "name", "date", "currencyCode", "description"],
        includeHistory: true,
      }),
    },
    {
      name: "journal-details",
      summary: "Inspect individual posted journal entry debit/credit lines",
      commands: resourceCrudCommands({
        resource: "journalEntryDetails",
        singular: "journal entry line",
        plural: "journal entry lines",
        columns: [
          "sourceId",
          "userEnteredDate",
          "accountName",
          "debit",
          "credit",
          "currencyCode",
          "description",
        ],
      }),
    },
  ],
};
