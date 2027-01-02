/**
 * FreshBooks time entries of other team members carry that member's numeric identity_id, while the
 * imported member is stored as fb-team-<uuid>. The list, its member filter, and Time Entry Details
 * should still name and filter that member. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { freshBooksEndpoints } from "../../shared/freshbooks-endpoints";
import { scopeOf } from "../ops/record-scope";
import type { OpContext } from "../ops/types";
import { isOwnTimeEntry } from "../services/record-scope";
import { freshbooksIdentityToUser } from "../repositories/freshbooks-team-identity";
import { runReport } from "../repositories/reports";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => t?.close());

describe("FreshBooks team time entries", () => {
  it("asks FreshBooks for every team member's time entries", () => {
    const endpoint = freshBooksEndpoints.find((e) => e.id === "timeEntries");
    expect(endpoint?.query).toEqual({ team: true });
  });

  it("returns no identity mappings on an empty database before any import", async () => {
    t = createTestApp();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    expect(freshbooksIdentityToUser(t.db).size).toBe(0);
    const list = await t.request(
      "GET",
      "/api/time-entries/list?from=2026-11-01&to=2026-11-30&limit=500",
    );
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(list.json.data.rows).toEqual([]);
  });

  it("names imported team members' time from the stored FreshBooks identity id", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    app.sqlite
      .prepare(
        "INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-pat",
        "random-uuid",
        "Pat",
        "Example",
        "pat@example.com",
        JSON.stringify({
          id: "fb-team-tm-uuid-pat",
          freshbooks_team_member_uuid: "tm-uuid-pat",
          status: "Invited",
        }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-pat",
        "business",
        "employee",
        JSON.stringify({ sourceId: "fb-team-tm-uuid-pat", status: "Invited" }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO source_exports (id, created_at, manifest_json) VALUES ('export-1', '2026-01-01', '{}')",
      )
      .run();
    const source = app.sqlite.prepare(
      "INSERT INTO source_records (id, export_id, endpoint_id, source_id, raw_json, imported_at) VALUES (?, 'export-1', 'teamMembers', ?, ?, '2026-01-01')",
    );
    source.run(
      "teamMembers:tm-uuid-pat",
      "tm-uuid-pat",
      JSON.stringify({
        uuid: "tm-uuid-pat",
        email: "pat@example.com",
        identity_id: 5151,
        first_name: "Pat",
        last_name: "Example",
      }),
    );
    source.run(
      "teamMembers:tm-uuid-lee",
      "tm-uuid-lee",
      JSON.stringify({ uuid: "tm-uuid-lee", email: "lee@example.com", identity_id: null }),
    );

    const insert = app.sqlite.prepare(
      "INSERT INTO time_entries (source_id, identity_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
    );
    insert.run(
      "te-pat",
      "5151",
      "2026-11-03T14:00:00Z",
      "2026-11-03T14:00:00",
      3600,
      "Pat work",
      JSON.stringify({ id: "te-pat", identity_id: 5151 }),
    );
    insert.run(
      "te-owner",
      "4242",
      "2026-11-04T14:00:00Z",
      "2026-11-04T14:00:00",
      1800,
      "Owner work",
      JSON.stringify({ id: "te-owner", identity_id: 4242 }),
    );

    const list = await app.request(
      "GET",
      "/api/time-entries/list?from=2026-11-01&to=2026-11-30&limit=500",
    );
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    const rows = list.json.data.rows as Array<{
      sourceId: string;
      identitySourceId: string;
      memberName: string | null;
      note: string;
    }>;
    const pat = rows.find((r) => r.sourceId === "te-pat");
    expect(pat).toMatchObject({
      identitySourceId: "fb-team-tm-uuid-pat",
      memberName: "Pat Example",
    });

    const filtered = await app.request(
      "GET",
      "/api/time-entries/list?from=2026-11-01&to=2026-11-30&limit=500&member=fb-team-tm-uuid-pat",
    );
    expect(filtered.status, JSON.stringify(filtered.json)).toBe(200);
    expect((filtered.json.data.rows as Array<{ sourceId: string }>).map((r) => r.sourceId)).toEqual(
      ["te-pat"],
    );

    const report = await app.request(
      "GET",
      "/api/reports/time-entry-details?start=2026-11-01&end=2026-11-30",
    );
    expect(report.status, JSON.stringify(report.json)).toBe(200);
    const lines = (report.json.rows as Array<{ kind: string; cells: unknown[] }>).filter(
      (r) => r.kind === "line",
    );
    expect(lines.map((r) => [r.cells[0], r.cells[4]])).toEqual(
      expect.arrayContaining([["Pat Example", "Pat work"]]),
    );

    const one = await app.request(
      "GET",
      "/api/reports/time-entry-details?start=2026-11-01&end=2026-11-30&teamMember=fb-team-tm-uuid-pat",
    );
    expect(
      (one.json.rows as Array<{ kind: string; cells: unknown[] }>)
        .filter((r) => r.kind === "line")
        .map((r) => r.cells[4]),
    ).toEqual(["Pat work"]);
    const memberScope = (userSourceId: string) =>
      scopeOf({
        db: app.db,
        sqlite: app.sqlite,
        session: {
          member: {
            userSourceId,
            role: "employee",
            assignedProjectIds: [],
            permissions: { capabilities: {}, modules: {} },
          },
        },
      } as unknown as OpContext);
    expect(isOwnTimeEntry(memberScope("fb-team-tm-uuid-pat"), { identitySourceId: "5151" })).toBe(
      true,
    );
    expect(isOwnTimeEntry(memberScope("fb-team-tm-uuid-pat"), { identitySourceId: "4242" })).toBe(
      false,
    );
    expect(isOwnTimeEntry(memberScope("another-user"), { identitySourceId: "5151" })).toBe(false);
  });

  const insertImportedPat = (
    app: ReturnType<typeof createTestApp>,
    opts: { billableRate?: number; costRate?: number; assignedProjectIds?: string[] } = {},
  ) => {
    const rates = {
      ...(opts.billableRate !== undefined ? { billableRate: opts.billableRate } : {}),
      ...(opts.costRate !== undefined ? { costRate: opts.costRate } : {}),
    };
    app.sqlite
      .prepare(
        "INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-pat",
        "random-uuid",
        "Pat",
        "Example",
        "pat@example.com",
        JSON.stringify({
          id: "fb-team-tm-uuid-pat",
          freshbooks_team_member_uuid: "tm-uuid-pat",
          freshbooks_identity_id: "5151",
          status: "Invited",
          ...rates,
        }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-pat",
        "business",
        "employee",
        JSON.stringify({
          sourceId: "fb-team-tm-uuid-pat",
          status: "Invited",
          assignedProjectIds: opts.assignedProjectIds ?? [],
          ...rates,
        }),
      );
  };

  it("freezes old rates on projects with imported FreshBooks time just like BosBooks-logged time", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    const clientId = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;

    insertImportedPat(app, { billableRate: 100, costRate: 40 });

    const makeProject = async (title: string) => {
      const res = await app.request("POST", "/api/resources/projects", {
        title,
        clientSourceId: clientId,
        rate: 50,
        billingMethod: "team_member_rate",
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data.sourceId as string;
    };

    const importedProject = await makeProject("Imported project");
    const localProject = await makeProject("BosBooks project");

    // Imported FreshBooks time entry carries Pat's numeric FreshBooks identity_id ("5151").
    app.sqlite
      .prepare(
        "INSERT INTO time_entries (source_id, identity_source_id, client_source_id, project_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
      )
      .run(
        "te-pat-imported",
        "5151",
        clientId,
        importedProject,
        "2026-11-03T14:00:00Z",
        "2026-11-03T14:00:00",
        7200,
        "Imported hours",
        JSON.stringify({ id: "te-pat-imported", identity_id: 5151 }),
      );

    // Time entry logged directly in BosBooks carries Pat's BosBooks userSourceId.
    const logged = await app.request("POST", "/api/resources/timeEntries", {
      duration: 7200,
      isLogged: true,
      startedAt: "2026-11-03T12:00:00",
      identitySourceId: "fb-team-tm-uuid-pat",
      projectSourceId: localProject,
      clientSourceId: clientId,
    });
    expect(logged.status, JSON.stringify(logged.json)).toBe(201);

    const previewRates = async (projectSourceId: string) => {
      const preview = await app.request(
        "POST",
        "/api/resources/timeEntries/all/actions/generate_invoice",
        { clientSourceId: clientId, projectSourceId, preview: true },
      );
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      return (preview.json.preview.lines as Array<Record<string, unknown>>).map((l) =>
        Number(l.unitCost ?? l.rate),
      );
    };

    const labourOf = (projectTitle: string) => {
      const r = runReport(app.db, "profitability-summary", {
        start: "2026-11-01",
        end: "2026-11-30",
        currency: "USD",
      });
      const col = r.columns.findIndex((c) => c.key === "labour") - 1;
      return r.rows.find((row) => row.label === projectTitle)!.cells[col];
    };

    // Before changing Pat's rate: both projects use the old profile rates (100 billable, 40 cost).
    expect(await previewRates(importedProject)).toEqual([100]);
    expect(await previewRates(localProject)).toEqual([100]);
    expect(labourOf("Imported project")).toBe(80);
    expect(labourOf("BosBooks project")).toBe(80);

    // Changing Pat's profile rates keeps the old rates frozen on BOTH existing projects.
    const updated = await app.request("PUT", "/api/team-members/fb-team-tm-uuid-pat", {
      billableRate: 150,
      costRate: 60,
    });
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);

    expect(await previewRates(localProject)).toEqual([100]);
    expect(await previewRates(importedProject)).toEqual([100]);
    expect(labourOf("BosBooks project")).toBe(80);
    expect(labourOf("Imported project")).toBe(80);

    // Pat's rateProjectIds includes both the imported-time project and the BosBooks-time project.
    const memberAfter = await app.request("GET", "/api/team-members/fb-team-tm-uuid-pat");
    expect(memberAfter.status, JSON.stringify(memberAfter.json)).toBe(200);
    expect(memberAfter.json.data.rateProjectIds).toEqual(
      expect.arrayContaining([importedProject, localProject]),
    );

    // Explicitly applying a new profile rate to existing projects updates both equally.
    const applied = await app.request("PUT", "/api/team-members/fb-team-tm-uuid-pat", {
      billableRate: 175,
      applyRatesToExistingProjects: true,
    });
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect(await previewRates(localProject)).toEqual([175]);
    expect(await previewRates(importedProject)).toEqual([175]);
  });

  it("includes members with imported FreshBooks time in a project's team rates", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    const clientId = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;
    const projectId = (
      await app.request("POST", "/api/resources/projects", {
        title: "Imported project",
        clientSourceId: clientId,
        rate: 50,
        billingMethod: "team_member_rate",
      })
    ).json.data.sourceId as string;

    insertImportedPat(app, { billableRate: 100 });

    app.sqlite
      .prepare(
        "INSERT INTO time_entries (source_id, identity_source_id, client_source_id, project_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
      )
      .run(
        "te-pat-imported",
        "5151",
        clientId,
        projectId,
        "2026-11-03T14:00:00Z",
        "2026-11-03T14:00:00",
        3600,
        "Imported hours",
        JSON.stringify({ id: "te-pat-imported", identity_id: 5151 }),
      );

    const rates = await app.request("GET", `/api/projects/${projectId}/team-rates`);
    expect(rates.status, JSON.stringify(rates.json)).toBe(200);
    expect(rates.json.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userSourceId: "fb-team-tm-uuid-pat",
          profileBillableRate: 100,
          billableRate: null,
        }),
      ]),
    );

    const set = await app.request("PUT", `/api/projects/${projectId}/team-rates`, {
      rates: [{ userSourceId: "fb-team-tm-uuid-pat", billableRate: 125 }],
    });
    expect(set.status, JSON.stringify(set.json)).toBe(200);
  });

  it("copies another member's previous week including imported FreshBooks-identity time entries", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    const clientId = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;
    const projectId = (
      await app.request("POST", "/api/resources/projects", {
        title: "Retainer work",
        clientSourceId: clientId,
      })
    ).json.data.sourceId as string;

    insertImportedPat(app, { assignedProjectIds: [projectId] });

    app.sqlite
      .prepare(
        "INSERT INTO time_entries (source_id, identity_source_id, client_source_id, project_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
      )
      .run(
        "te-pat-prev",
        "5151",
        clientId,
        projectId,
        "2026-11-03T12:00:00Z",
        "2026-11-03T12:00:00",
        3600,
        "Previous week imported work",
        JSON.stringify({ id: "te-pat-prev", identity_id: 5151 }),
      );

    const copied = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-11-09", identitySourceId: "fb-team-tm-uuid-pat" },
    );
    expect(copied.status, JSON.stringify(copied.json)).toBe(200);
    expect(copied.json.copied).toBe(1);
  });

  it("never lets a FreshBooks alias override another member's native BosBooks id", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    const clientId = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;
    const alexProject = (
      await app.request("POST", "/api/resources/projects", {
        title: "Alex project",
        clientSourceId: clientId,
        rate: 50,
        billingMethod: "team_member_rate",
      })
    ).json.data.sourceId as string;

    // Pat's saved FreshBooks alias "5151" collides with Alex's native BosBooks user source_id "5151".
    insertImportedPat(app, { billableRate: 100 });
    app.sqlite
      .prepare(
        "INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(
        "5151",
        "alex-identity-uuid",
        "Alex",
        "Example",
        "alex@example.com",
        JSON.stringify({ id: "5151", status: "Active", billableRate: 90 }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, 1, ?)",
      )
      .run(
        "5151",
        "business",
        "employee",
        JSON.stringify({
          sourceId: "5151",
          status: "Active",
          billableRate: 90,
          assignedProjectIds: [],
        }),
      );

    app.sqlite
      .prepare(
        "INSERT INTO time_entries (source_id, identity_source_id, client_source_id, project_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
      )
      .run(
        "te-alex-native",
        "5151",
        clientId,
        alexProject,
        "2026-11-03T12:00:00Z",
        "2026-11-03T12:00:00",
        3600,
        "Alex native work",
        JSON.stringify({ id: "te-alex-native", identity_id: "5151" }),
      );

    expect(freshbooksIdentityToUser(app.db).has("5151")).toBe(false);

    // Pat must not inherit Alex's project in rateProjectIds or on a profile rate change.
    const patBefore = await app.request("GET", "/api/team-members/fb-team-tm-uuid-pat");
    expect(patBefore.status, JSON.stringify(patBefore.json)).toBe(200);
    expect(patBefore.json.data.rateProjectIds).not.toContain(alexProject);

    const patUpdated = await app.request("PUT", "/api/team-members/fb-team-tm-uuid-pat", {
      billableRate: 150,
    });
    expect(patUpdated.status, JSON.stringify(patUpdated.json)).toBe(200);

    // Alex's project team rates include Alex, never Pat, and Alex's unbilled rate stays 90.
    const teamRates = await app.request("GET", `/api/projects/${alexProject}/team-rates`);
    expect(teamRates.status, JSON.stringify(teamRates.json)).toBe(200);
    const rateUserIds = (teamRates.json.data as Array<{ userSourceId: string }>).map(
      (r) => r.userSourceId,
    );
    expect(rateUserIds).toContain("5151");
    expect(rateUserIds).not.toContain("fb-team-tm-uuid-pat");

    const preview = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      { clientSourceId: clientId, projectSourceId: alexProject, preview: true },
    );
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    expect(
      (preview.json.preview.lines as Array<Record<string, unknown>>).map((l) =>
        Number(l.unitCost ?? l.rate),
      ),
    ).toEqual([90]);

    // Copying Pat's previous week must not copy Alex's time entries.
    const copyPat = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-11-09", identitySourceId: "fb-team-tm-uuid-pat" },
    );
    expect(copyPat.status, JSON.stringify(copyPat.json)).toBe(400);
  });

  it("handles multiple FreshBooks aliases, alternate member ids, and isolates unrelated members", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    const clientId = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;
    const makeProject = async (title: string) => {
      const res = await app.request("POST", "/api/resources/projects", {
        title,
        clientSourceId: clientId,
        rate: 50,
        billingMethod: "team_member_rate",
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data.sourceId as string;
    };

    const patProjectA = await makeProject("Pat alias A");
    const patProjectB = await makeProject("Pat alias B");
    const leeProject = await makeProject("Lee project");

    // Pat has saved alias "5151" plus a second alias "6161" in source_records, and identityUuid "random-uuid".
    insertImportedPat(app, { billableRate: 100 });
    app.sqlite
      .prepare(
        "INSERT INTO source_exports (id, created_at, manifest_json) VALUES ('export-1', '2026-01-01', '{}')",
      )
      .run();
    app.sqlite
      .prepare(
        "INSERT INTO source_records (id, export_id, endpoint_id, source_id, raw_json, imported_at) VALUES (?, 'export-1', 'teamMembers', ?, ?, '2026-01-01')",
      )
      .run(
        "teamMembers:tm-uuid-pat-alt",
        "tm-uuid-pat-alt",
        JSON.stringify({
          uuid: "tm-uuid-pat-alt",
          email: "pat@example.com",
          identity_id: 6161,
        }),
      );

    // Unrelated imported member Lee with alias "7171".
    app.sqlite
      .prepare(
        "INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-lee",
        "lee-identity-uuid",
        "Lee",
        "Example",
        "lee@example.com",
        JSON.stringify({
          id: "fb-team-tm-uuid-lee",
          freshbooks_team_member_uuid: "tm-uuid-lee",
          freshbooks_identity_id: "7171",
          status: "Invited",
          billableRate: 80,
        }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-lee",
        "business",
        "employee",
        JSON.stringify({
          sourceId: "fb-team-tm-uuid-lee",
          status: "Invited",
          billableRate: 80,
          assignedProjectIds: [],
        }),
      );

    const insertTime = app.sqlite.prepare(
      "INSERT INTO time_entries (source_id, identity_source_id, client_source_id, project_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
    );
    insertTime.run(
      "te-pat-a",
      "5151",
      clientId,
      patProjectA,
      "2026-11-03T10:00:00Z",
      "2026-11-03T10:00:00",
      3600,
      "Pat work A",
      JSON.stringify({ id: "te-pat-a", identity_id: 5151 }),
    );
    insertTime.run(
      "te-pat-b",
      "6161",
      clientId,
      patProjectB,
      "2026-11-04T10:00:00Z",
      "2026-11-04T10:00:00",
      3600,
      "Pat work B",
      JSON.stringify({ id: "te-pat-b", identity_id: 6161 }),
    );
    insertTime.run(
      "te-lee",
      "7171",
      clientId,
      leeProject,
      "2026-11-04T11:00:00Z",
      "2026-11-04T11:00:00",
      3600,
      "Lee work",
      JSON.stringify({ id: "te-lee", identity_id: 7171 }),
    );

    const patBefore = await app.request("GET", "/api/team-members/fb-team-tm-uuid-pat");
    expect(patBefore.status, JSON.stringify(patBefore.json)).toBe(200);
    expect(patBefore.json.data.rateProjectIds).toEqual(
      expect.arrayContaining([patProjectA, patProjectB]),
    );
    expect(patBefore.json.data.rateProjectIds).not.toContain(leeProject);

    // Rate change freezes both of Pat's alias projects and leaves Lee's project untouched.
    const updated = await app.request("PUT", "/api/team-members/fb-team-tm-uuid-pat", {
      billableRate: 150,
    });
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);

    const previewRates = async (projectSourceId: string) => {
      const preview = await app.request(
        "POST",
        "/api/resources/timeEntries/all/actions/generate_invoice",
        { clientSourceId: clientId, projectSourceId, preview: true },
      );
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      return (preview.json.preview.lines as Array<Record<string, unknown>>).map((l) =>
        Number(l.unitCost ?? l.rate),
      );
    };
    expect(await previewRates(patProjectA)).toEqual([100]);
    expect(await previewRates(patProjectB)).toEqual([100]);
    expect(await previewRates(leeProject)).toEqual([80]);

    const ratesB = await app.request("GET", `/api/projects/${patProjectB}/team-rates`);
    expect(ratesB.status, JSON.stringify(ratesB.json)).toBe(200);
    const idsB = (ratesB.json.data as Array<{ userSourceId: string }>).map((r) => r.userSourceId);
    expect(idsB).toContain("fb-team-tm-uuid-pat");
    expect(idsB).not.toContain("fb-team-tm-uuid-lee");

    const ratesLee = await app.request("GET", `/api/projects/${leeProject}/team-rates`);
    expect(ratesLee.status, JSON.stringify(ratesLee.json)).toBe(200);
    const idsLee = (ratesLee.json.data as Array<{ userSourceId: string }>).map(
      (r) => r.userSourceId,
    );
    expect(idsLee).toContain("fb-team-tm-uuid-lee");
    expect(idsLee).not.toContain("fb-team-tm-uuid-pat");

    // Copying Pat's previous week using Pat's alternate identityUuid resolves to Pat, copies
    // both FreshBooks-alias entries under Pat's canonical userSourceId, and excludes Lee's time.
    const copied = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-11-09", identitySourceId: "random-uuid" },
    );
    expect(copied.status, JSON.stringify(copied.json)).toBe(200);
    expect(copied.json.copied).toBe(2);
    const copiedRows = copied.json.data as Array<{ note: string; identitySourceId: string }>;
    expect(copiedRows.map((r) => r.note).sort()).toEqual(["Pat work A", "Pat work B"]);
    expect(copiedRows.every((r) => r.identitySourceId === "fb-team-tm-uuid-pat")).toBe(true);
  });

  it("protects id-only membership ids from FreshBooks alias collisions and keeps copy targets consistent", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    const clientId = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;
    const makeProject = async (title: string) => {
      const res = await app.request("POST", "/api/resources/projects", {
        title,
        clientSourceId: clientId,
        rate: 50,
        billingMethod: "team_member_rate",
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data.sourceId as string;
    };

    const idOnlyProject = await makeProject("Id-only membership project");
    const inactiveProject = await makeProject("Inactive project");
    const contractorProject = await makeProject("Contractor project");

    // Pat has saved alias "5151". Morgan has an id-only membership ({ id: "5151" }, no sourceId).
    insertImportedPat(app, { billableRate: 100 });
    app.sqlite
      .prepare(
        "INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(
        "user-morgan",
        "morgan-uuid",
        "Morgan",
        "Example",
        "morgan@example.com",
        JSON.stringify({ id: "user-morgan", status: "Active", billableRate: 95 }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, 1, ?)",
      )
      .run(
        "user-morgan",
        "business",
        "employee",
        JSON.stringify({ id: "5151", status: "Active", billableRate: 95, assignedProjectIds: [] }),
      );

    // Overlapping native identifiers:
    // - Inactive member "overlap-inactive" vs active employee Casey whose membership sourceId is "overlap-inactive".
    // - Active contractor "overlap-contractor" vs active employee Dana whose identityUuid is "overlap-contractor".
    const insertUser = app.sqlite.prepare(
      "INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, ?, ?, ?, 1, ?)",
    );
    const insertMembership = app.sqlite.prepare(
      "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, ?, ?)",
    );
    insertUser.run(
      "overlap-inactive",
      "inactive-uuid",
      "Riley",
      "Example",
      "riley@example.com",
      JSON.stringify({ id: "overlap-inactive", status: "Archived", visibilityState: 1 }),
    );
    insertMembership.run(
      "overlap-inactive",
      "business",
      "employee",
      0,
      JSON.stringify({
        sourceId: "overlap-inactive",
        status: "Archived",
        visibilityState: 1,
        assignedProjectIds: [],
      }),
    );
    insertUser.run(
      "user-casey",
      "casey-uuid",
      "Casey",
      "Example",
      "casey@example.com",
      JSON.stringify({ id: "user-casey", status: "Active" }),
    );
    insertMembership.run(
      "user-casey",
      "business",
      "employee",
      1,
      JSON.stringify({ sourceId: "overlap-inactive", status: "Active", assignedProjectIds: [] }),
    );
    insertUser.run(
      "overlap-contractor",
      "contractor-uuid",
      "Jordan",
      "Example",
      "jordan@example.com",
      JSON.stringify({ id: "overlap-contractor", status: "Active" }),
    );
    insertMembership.run(
      "overlap-contractor",
      "business",
      "contractor",
      1,
      JSON.stringify({
        sourceId: "overlap-contractor",
        status: "Active",
        assignedProjectIds: [],
      }),
    );
    insertUser.run(
      "user-dana",
      "overlap-contractor",
      "Dana",
      "Example",
      "dana@example.com",
      JSON.stringify({ id: "user-dana", status: "Active" }),
    );
    insertMembership.run(
      "user-dana",
      "business",
      "employee",
      1,
      JSON.stringify({ sourceId: "user-dana", status: "Active", assignedProjectIds: [] }),
    );

    const insertTime = app.sqlite.prepare(
      "INSERT INTO time_entries (source_id, identity_source_id, client_source_id, project_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
    );
    insertTime.run(
      "te-morgan",
      "5151",
      clientId,
      idOnlyProject,
      "2026-11-03T10:00:00Z",
      "2026-11-03T10:00:00",
      3600,
      "Morgan id-only work",
      JSON.stringify({ id: "te-morgan", identity_id: "5151" }),
    );
    insertTime.run(
      "te-riley",
      "overlap-inactive",
      clientId,
      inactiveProject,
      "2026-11-03T11:00:00Z",
      "2026-11-03T11:00:00",
      3600,
      "Riley inactive work",
      JSON.stringify({ id: "te-riley", identity_id: "overlap-inactive" }),
    );
    insertTime.run(
      "te-jordan",
      "overlap-contractor",
      clientId,
      contractorProject,
      "2026-11-03T12:00:00Z",
      "2026-11-03T12:00:00",
      3600,
      "Jordan contractor work",
      JSON.stringify({ id: "te-jordan", identity_id: "overlap-contractor" }),
    );

    // 1. Morgan's id-only membership id "5151" is protected from Pat's FreshBooks alias.
    expect(freshbooksIdentityToUser(app.db).has("5151")).toBe(false);
    const pat = await app.request("GET", "/api/team-members/fb-team-tm-uuid-pat");
    expect(pat.status, JSON.stringify(pat.json)).toBe(200);
    expect(pat.json.data.rateProjectIds).not.toContain(idOnlyProject);
    const rates = await app.request("GET", `/api/projects/${idOnlyProject}/team-rates`);
    expect(rates.status, JSON.stringify(rates.json)).toBe(200);
    const rateUserIds = (rates.json.data as Array<{ userSourceId: string }>).map(
      (r) => r.userSourceId,
    );
    expect(rateUserIds).toContain("user-morgan");
    expect(rateUserIds).not.toContain("fb-team-tm-uuid-pat");

    // 2. Requesting copy_previous_week for an id owned by an inactive member or contractor is refused,
    // even when an active employee has a colliding secondary id.
    const copyInactive = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-11-09", identitySourceId: "overlap-inactive" },
    );
    expect(copyInactive.status, JSON.stringify(copyInactive.json)).toBe(400);

    const copyContractor = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-11-09", identitySourceId: "overlap-contractor" },
    );
    expect(copyContractor.status, JSON.stringify(copyContractor.json)).toBe(403);

    // 3. Copying Casey or Dana does not expand into secondary ids owned by Riley or Jordan.
    const copyCasey = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-11-09", identitySourceId: "user-casey" },
    );
    expect(copyCasey.status, JSON.stringify(copyCasey.json)).toBe(400);

    const copyDana = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-11-09", identitySourceId: "user-dana" },
    );
    expect(copyDana.status, JSON.stringify(copyDana.json)).toBe(400);
  });
});
