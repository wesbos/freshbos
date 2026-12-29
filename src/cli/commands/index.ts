import type { CommandGroup } from "../types";
import { accountingGroup } from "./accounting";
import { agreementsGroup } from "./agreements";
import { authGroup } from "./auth";
import { adminGroup, backupsGroup, demoGroup, importGroup } from "./backups";
import { bankingGroup } from "./banking";
import { billsGroup } from "./bills";
import { businessGroup } from "./business";
import { itemsGroup, taxesGroup } from "./catalog";
import { clientsGroup } from "./clients";
import { configGroup } from "./config";
import { dashboardGroup } from "./dashboard";
import { estimatesGroup } from "./estimates";
import { expensesGroup } from "./expenses";
import { emailsGroup, filesGroup } from "./files";
import { invoicesGroup } from "./invoices";
import { checkoutLinksGroup, creditNotesGroup, otherIncomeGroup, paymentsGroup } from "./payments";
import { apiGroup, portalGroup, publicGroup, resourcesGroup } from "./portal";
import { projectsGroup, timeGroup } from "./projects";
import { recurringGroup, retainersGroup } from "./recurring";
import { reportsGroup } from "./reports";
import { appsGroup, pluginsGroup, settingsGroup, webhooksGroup } from "./settings";
import { setupGroup } from "./setup";
import { notificationsGroup, teamGroup } from "./team";

export const COMMAND_REGISTRY: readonly CommandGroup[] = [
  configGroup,
  authGroup,
  setupGroup,
  businessGroup,
  dashboardGroup,
  clientsGroup,
  invoicesGroup,
  estimatesGroup,
  paymentsGroup,
  creditNotesGroup,
  otherIncomeGroup,
  checkoutLinksGroup,
  recurringGroup,
  retainersGroup,
  expensesGroup,
  billsGroup,
  projectsGroup,
  timeGroup,
  itemsGroup,
  taxesGroup,
  agreementsGroup,
  bankingGroup,
  accountingGroup,
  reportsGroup,
  filesGroup,
  emailsGroup,
  teamGroup,
  notificationsGroup,
  settingsGroup,
  webhooksGroup,
  appsGroup,
  pluginsGroup,
  backupsGroup,
  importGroup,
  demoGroup,
  adminGroup,
  portalGroup,
  publicGroup,
  resourcesGroup,
  apiGroup,
];
