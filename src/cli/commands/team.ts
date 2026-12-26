import type { CommandGroup } from "../types";
import { endpointCommand, liftIntoRecord } from "./crud";

const INVITE_FIELDS = ["inviteUrl", "emailSent", "emailError"];

export const teamGroup: CommandGroup = {
  name: "team",
  aliases: ["team-members"],
  summary: "Manage team members, roles, invites, permissions and password resets",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List team members in the current business",
      method: "GET",
      path: "/api/team-members",
      columns: ["sourceId", "fullName", "email", "role", "status"],
      bulkKeys: ["roles"],
    }),
    endpointCommand({
      name: "get",
      summary: "Get details for a team member",
      method: "GET",
      path: "/api/team-members/:sourceId",
      args: [{ name: "sourceId", description: "Team member sourceId", required: true }],
    }),
    liftIntoRecord(
      endpointCommand({
        name: "create",
        summary: "Add / invite a new team member",
        method: "POST",
        path: "/api/team-members",
        options: [
          { name: "first-name", type: "string", description: "First name" },
          { name: "last-name", type: "string", description: "Last name" },
          { name: "email", type: "string", description: "Email address" },
          {
            name: "role",
            type: "string",
            description: "Role name (owner, admin, manager, employee, contractor, accountant)",
          },
        ],
        bodyMap: {
          "first-name": "firstName",
          "last-name": "lastName",
          email: "email",
          role: "role",
        },
      }),
      {
        fields: INVITE_FIELDS,
        idsNote: ({ sourceId, inviteUrl }) =>
          inviteUrl === undefined
            ? undefined
            : `The invitation link was not shown. To get a new one, run: bosbooks team invite ${String(sourceId)}`,
      },
    ),
    endpointCommand({
      name: "update",
      summary: "Update a team member's role, rate or status",
      method: "PUT",
      path: "/api/team-members/:sourceId",
      args: [{ name: "sourceId", description: "Team member sourceId", required: true }],
    }),
    endpointCommand({
      name: "delete",
      summary: "Remove or archive a team member",
      method: "DELETE",
      path: "/api/team-members/:sourceId",
      args: [{ name: "sourceId", description: "Team member sourceId", required: true }],
    }),
    liftIntoRecord(
      endpointCommand({
        name: "invite",
        summary: "Send or resend a team member invitation email",
        method: "POST",
        path: "/api/team-members/:sourceId/invite",
        args: [{ name: "sourceId", description: "Team member sourceId", required: true }],
        sendEmptyObject: true,
      }),
      {
        fields: INVITE_FIELDS,
        idField: "inviteUrl",
        idsNote: ({ inviteUrl, emailSent }) =>
          inviteUrl === undefined
            ? `The server did not return the link. The invitation email was ${emailSent ? "" : "not "}sent.`
            : undefined,
      },
    ),
    endpointCommand({
      name: "permissions-set",
      summary: "Update a team member's granular permissions (PUT)",
      method: "PUT",
      path: "/api/team-members/:sourceId/permissions",
      args: [{ name: "sourceId", description: "Team member sourceId", required: true }],
    }),
    endpointCommand({
      name: "permissions-apply",
      summary: "Apply a permission update action for a team member (POST)",
      method: "POST",
      path: "/api/team-members/:sourceId/permissions",
      args: [{ name: "sourceId", description: "Team member sourceId", required: true }],
    }),
    endpointCommand({
      name: "reset-password",
      summary: "Trigger a password reset for a team member",
      method: "POST",
      path: "/api/team-members/:sourceId/reset-password",
      args: [{ name: "sourceId", description: "Team member sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "roles",
      summary: "List built-in role definitions and default permissions",
      method: "GET",
      path: "/api/team-members/roles",
      columns: ["role", "label", "level", "description"],
    }),
  ],
};

export const notificationsGroup: CommandGroup = {
  name: "notifications",
  aliases: ["notify"],
  summary: "List notifications, mark read/seen, manage preferences and dismissed UI banners",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List in-app notifications",
      method: "GET",
      path: "/api/notifications",
      options: [
        {
          name: "unread",
          type: "boolean",
          description: "Only unread notifications (filter=unread)",
        },
      ],
      paging: { kind: "next", max: 200 },
      queryTransform(ctx, query) {
        if (ctx.options.unread === true) {
          return { ...query, filter: "unread" };
        }
        return query;
      },
      columns: ["id", "type", "title", "read", "createdAt"],
    }),
    endpointCommand({
      name: "update",
      summary: "Update a notification (e.g. mark read/unread)",
      method: "PATCH",
      path: "/api/notifications/:id",
      args: [{ name: "id", description: "Notification ID", required: true }],
    }),
    endpointCommand({
      name: "mark-read",
      summary: "Mark notifications as read",
      method: "POST",
      path: "/api/notifications/mark-read",
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "seen",
      summary: "Mark notification bell as seen",
      method: "POST",
      path: "/api/notifications/seen",
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "preferences",
      summary: "Get notification delivery preferences",
      method: "GET",
      path: "/api/notifications/preferences",
    }),
    endpointCommand({
      name: "preferences-set",
      summary: "Update notification delivery preferences",
      method: "PUT",
      path: "/api/notifications/preferences",
    }),
    endpointCommand({
      name: "closed-banners",
      summary: "List dismissed onboarding/status banners",
      method: "GET",
      path: "/api/closed-banners",
    }),
    endpointCommand({
      name: "dismiss-banner",
      summary: "Dismiss an onboarding/status banner",
      method: "POST",
      path: "/api/closed-banners",
      options: [{ name: "banner", type: "string", description: "Banner identifier" }],
      bodyMap: { banner: "id" },
    }),
  ],
};
