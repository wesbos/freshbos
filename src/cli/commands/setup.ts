import type { CommandGroup } from "../types";
import { endpointCommand } from "./crud";

export const setupGroup: CommandGroup = {
  name: "setup",
  summary: "First-run setup, health checks, updates, recovery and system diagnostics",
  commands: [
    endpointCommand({
      name: "health",
      summary: "Check BosBooks server health, runtime, version and commit",
      method: "GET",
      path: "/api/health",
      skipAuth: true,
    }),
    endpointCommand({
      name: "status",
      summary: "Check whether first-run setup is needed",
      method: "GET",
      path: "/api/setup/status",
      skipAuth: true,
    }),
    endpointCommand({
      name: "init",
      summary: "Run initial business and owner account setup",
      method: "POST",
      path: "/api/setup",
      options: [
        { name: "setup-code", type: "string", description: "One-time setup code or SETUP_TOKEN" },
      ],
      bodyMap: { "setup-code": "setupCode" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "offsite-list",
      summary: "List off-site backups available during first-run setup restore",
      method: "POST",
      path: "/api/setup/offsite/list",
      readOnly: true,
      skipAuth: true,
    }),
    endpointCommand({
      name: "offsite-restore",
      summary: "Restore an off-site backup during first-run setup",
      method: "POST",
      path: "/api/setup/offsite/restore",
      skipAuth: true,
    }),
    endpointCommand({
      name: "update-check",
      summary: "Check for newer BosBooks releases",
      method: "GET",
      path: "/api/system/update",
    }),
    endpointCommand({
      name: "update-steps-done",
      summary: "Mark manual post-update steps completed through a release version",
      method: "POST",
      path: "/api/system/update",
      options: [
        {
          name: "steps-done",
          type: "string",
          description: "Release version whose manual steps are done (e.g. 0.8.54)",
        },
      ],
      bodyMap: { "steps-done": "stepsDone" },
    }),
    endpointCommand({
      name: "run-alarm",
      summary: "Trigger the Durable Object alarm immediately (development Worker only)",
      method: "POST",
      path: "/api/system/run-alarm",
      options: [
        { name: "invoice", type: "string", description: "Optional invoiceSourceId to retry" },
      ],
      queryMap: { invoice: "invoiceSourceId" },
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "error-tracking-test",
      summary: "Send a test event to Sentry error tracking",
      method: "POST",
      path: "/api/system/error-tracking-test",
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "recovery-status",
      summary: "Inspect account/installation recovery status",
      method: "GET",
      path: "/api/recovery",
      skipAuth: true,
    }),
    endpointCommand({
      name: "recovery-run",
      summary: "Execute a recovery action",
      method: "POST",
      path: "/api/recovery",
      skipAuth: true,
    }),
  ],
};
