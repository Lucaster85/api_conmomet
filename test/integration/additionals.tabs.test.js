"use strict";
// GET /additionals?tab=... — pestañas por etapa y contadores (FLOWS.md §96).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget } = require("../factories/budget");

let counter = 0;

async function createAdditional({ creator, client, status = "active", budget = "draft", name } = {}) {
  counter += 1;
  const owner = client || await createClient();
  const project = await db.Project.create({
    name: name || `Adicional Tab ${counter}`,
    code: `A-TAB-${counter}-${Math.floor(Math.random() * 1e6)}`,
    client_id: owner.id,
    is_additional: true,
    status,
    start_date: "2026-12-01",
  });
  if (budget) {
    await createBudget({ clientId: owner.id, createdBy: creator.user.id, status: budget, project_id: project.id });
  }
  return project;
}

const ids = (res) => res.body.data.map((row) => row.id).sort((a, b) => a - b);

async function seed(actor) {
  const client = await createClient();
  return {
    client,
    working: await createAdditional({ creator: actor, client }),
    workingApproved: await createAdditional({ creator: actor, status: "paused", budget: "approved" }),
    toBudget: await createAdditional({ creator: actor, client, status: "completed" }),
    rejected: await createAdditional({ creator: actor, status: "completed", budget: "rejected" }),
    withoutBudget: await createAdditional({ creator: actor, status: "completed", budget: null }),
    sent: await createAdditional({ creator: actor, status: "completed", budget: "sent" }),
    approved: await createAdditional({ creator: actor, client, status: "completed", budget: "approved" }),
    cancelled: await createAdditional({ creator: actor, status: "cancelled" }),
  };
}

describe("GET /additionals?tab", () => {
  it("cada pestaña devuelve solo los suyos, con los contadores de todas", async () => {
    const actor = await createActor({ permissions: ["additionals_read"] });
    const s = await seed(actor);
    const expected = {
      active: [s.working, s.workingApproved],
      to_budget: [s.toBudget, s.rejected, s.withoutBudget],
      sent: [s.sent],
      approved: [s.approved],
      cancelled: [s.cancelled],
    };

    for (const [tab, projects] of Object.entries(expected)) {
      const res = await as(actor).get(`/additionals?tab=${tab}`);
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual(projects.map((p) => p.id).sort((a, b) => a - b));
      expect(res.body.data.every((row) => row.stage === tab)).toBe(true);
      expect(res.body.counts).toEqual({ active: 2, to_budget: 3, sent: 1, approved: 1, cancelled: 1 });
    }
  });

  it("los contadores respetan el resto de los filtros", async () => {
    const actor = await createActor({ permissions: ["additionals_read"] });
    const { client, approved } = await seed(actor);

    const res = await as(actor).get(`/additionals?tab=approved&client_id=${client.id}`);

    expect(ids(res)).toEqual([approved.id]);
    expect(res.body.counts).toEqual({ active: 1, to_budget: 1, sent: 0, approved: 1, cancelled: 0 });
  });

  it("con 'asignados a mí' la pestaña decide la etapa (también trae terminados)", async () => {
    const actor = await createActor({ permissions: ["additionals_read"] });
    const { toBudget, working } = await seed(actor);
    await toBudget.addBudgetAssignee(actor.user.id);
    await working.addBudgetAssignee(actor.user.id);

    const res = await as(actor).get("/additionals?tab=to_budget&assigned_to_me=true");

    expect(ids(res)).toEqual([toBudget.id]);
    expect(res.body.counts).toEqual({ active: 1, to_budget: 1, sent: 0, approved: 0, cancelled: 0 });
  });

  it("la ficha informa en qué etapa está", async () => {
    const actor = await createActor({ permissions: ["additionals_read"] });
    const { sent } = await seed(actor);

    const res = await as(actor).get(`/additionals/${sent.id}`);

    expect(res.body.data.stage).toBe("sent");
  });

  it("rechaza una pestaña inexistente", async () => {
    const actor = await createActor({ permissions: ["additionals_read"] });
    const res = await as(actor).get("/additionals?tab=facturados");
    expect(res.status).toBe(400);
  });

  it("sin 'tab' no cambia: oculta terminados y cancelados y no manda contadores", async () => {
    const actor = await createActor({ permissions: ["additionals_read"] });
    const { working, workingApproved } = await seed(actor);

    const res = await as(actor).get("/additionals");

    expect(ids(res)).toEqual([working.id, workingApproved.id].sort((a, b) => a - b));
    expect(res.body.counts).toBeUndefined();
  });

  it("sin additionals_read responde 401", async () => {
    const actor = await createActor({ permissions: [] });
    const res = await as(actor).get("/additionals?tab=active");
    expect(res.status).toBe(401);
  });
});
