"use strict";
// Asignación de adicionales con bitácora (FLOWS.md §88): PUT /additionals/:id/assign, asignación en el
// alta (POST /additionals), evento `finished` de PUT /additionals/:id/finish, GET /additionals/:id/history,
// GET /additionals?assigned_to_me=true + last_assignment, GET /lookup/additional-assignees y el backfill
// de la migración 20261202100003.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget } = require("../factories/budget");
const backfillMigration = require("../../migrations/20261202100003-backfill-additional-finished-events");

let counter = 0;

async function createAdditional({ creator, status = "active", budgetStatus = "draft", ...overrides } = {}) {
  counter += 1;
  const client = await createClient();
  const project = await db.Project.create({
    name: `Adicional Asignable ${counter}`,
    code: `A-ASG-${String(counter).padStart(3, "0")}-${Math.floor(Math.random() * 1e6)}`,
    client_id: client.id,
    is_additional: true,
    status,
    start_date: "2026-11-01",
    ...overrides,
  });
  const budget = await createBudget({ clientId: client.id, createdBy: creator.user.id, status: budgetStatus, project_id: project.id });
  return { project, budget, client };
}

// notify() es fire-and-forget (no se espera): se espera a que aparezcan las filas.
async function waitForNotifications(where, expected) {
  for (let i = 0; i < 40; i += 1) {
    const rows = await db.Notification.findAll({ where });
    if (rows.length >= expected) return rows;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return db.Notification.findAll({ where });
}

const logsOf = (project) => db.AdditionalAssignmentLog.findAll({
  where: { project_id: project.id },
  include: [{ model: db.User, as: "recipients", attributes: ["id"], through: { attributes: [] } }],
  order: [["id", "ASC"]],
});
const sortedIds = (users) => users.map((u) => u.id).sort((a, b) => a - b);

describe("PUT /additionals/:id/assign", () => {
  it("asigna responsables con comentario, deja el evento assigned y avisa a los asignados menos a quien asigna", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const b = await createActor({ permissions: ["additionals_update"] });
    const { project } = await createAdditional({ creator: actor });

    const res = await as(actor).put(`/additionals/${project.id}/assign`)
      .send({ assignee_ids: [a.user.id, b.user.id, actor.user.id], comment: "  Armá el presupuesto de materiales  " });

    expect(res.status).toBe(200);
    expect(sortedIds(res.body.data.budgetAssignees)).toEqual(sortedIds([a.user, b.user, actor.user]));
    const [log] = await logsOf(project);
    expect(log.event).toBe("assigned");
    expect(log.comment).toBe("Armá el presupuesto de materiales");
    expect(log.changed_by).toBe(actor.user.id);
    expect(sortedIds(log.recipients)).toEqual(sortedIds([a.user, b.user, actor.user]));

    const notifs = await waitForNotifications({ type: "additional_assigned" }, 2);
    expect(notifs.map((n) => n.user_id).sort((x, y) => x - y)).toEqual(sortedIds([a.user, b.user]));
    expect(notifs[0].title).toBe("Te asignaron un adicional");
    expect(notifs[0].body).toBe(`${project.code}: Armá el presupuesto de materiales`);
    expect(notifs[0].url).toBe(`/dashboard/additionals/${project.id}`);
  });

  it("sin comentario avisa con código y nombre", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const { project } = await createAdditional({ creator: actor });

    const res = await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [a.user.id] });

    expect(res.status).toBe(200);
    const [log] = await logsOf(project);
    expect(log.comment).toBeNull();
    const [notif] = await waitForNotifications({ type: "additional_assigned" }, 1);
    expect(notif.body).toBe(`${project.code} — ${project.name}`);
  });

  it("reasignar deja el evento reassigned y reemplaza el set completo", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const b = await createActor({ permissions: ["additionals_update"] });
    const { project } = await createAdditional({ creator: actor });

    await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [a.user.id] });
    const res = await as(a).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [b.user.id], comment: "Te la paso" });

    expect(res.status).toBe(200);
    expect(sortedIds(res.body.data.budgetAssignees)).toEqual([b.user.id]);
    const logs = await logsOf(project);
    expect(logs.map((l) => l.event)).toEqual(["assigned", "reassigned"]);
    expect(sortedIds(logs[0].recipients)).toEqual([a.user.id]);
    expect(sortedIds(logs[1].recipients)).toEqual([b.user.id]);
    expect(logs[1].changed_by).toBe(a.user.id);
  });

  it("sin responsables da 400", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const { project } = await createAdditional({ creator: actor });

    const res = await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [] });

    expect(res.status).toBe(400);
    expect(await logsOf(project)).toHaveLength(0);
  });

  it("un comentario de más de 1000 caracteres da 400", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const { project } = await createAdditional({ creator: actor });

    const res = await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [a.user.id], comment: "x".repeat(1001) });

    expect(res.status).toBe(400);
    expect(await logsOf(project)).toHaveLength(0);
  });

  it("asignar a alguien sin additionals_update da 400; con admin_granted se puede", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const sinPermiso = await createActor({ permissions: ["additionals_read"] });
    const admin = await createActor({ role: "admin" });
    const { project } = await createAdditional({ creator: actor });

    const bad = await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [sinPermiso.user.id] });
    expect(bad.status).toBe(400);
    expect(await project.countBudgetAssignees()).toBe(0);

    const ok = await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [admin.user.id] });
    expect(ok.status).toBe(200);
  });

  it("no se puede asignar un adicional cancelado ni uno completado", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const { project: cancelado } = await createAdditional({ creator: actor, status: "cancelled" });
    const { project: completado } = await createAdditional({ creator: actor, status: "completed" });

    expect((await as(actor).put(`/additionals/${cancelado.id}/assign`).send({ assignee_ids: [a.user.id] })).status).toBe(400);
    expect((await as(actor).put(`/additionals/${completado.id}/assign`).send({ assignee_ids: [a.user.id] })).status).toBe(400);
  });

  it("404 si no es un adicional", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const client = await createClient();
    const proyecto = await db.Project.create({ name: "Proyecto común", code: `P-ASG-${Date.now()}`, client_id: client.id });

    const res = await as(actor).put(`/additionals/${proyecto.id}/assign`).send({ assignee_ids: [a.user.id] });

    expect(res.status).toBe(404);
  });

  it("sin additionals_update no puede asignar; con admin_granted sí", async () => {
    const lector = await createActor({ permissions: ["additionals_read"] });
    const admin = await createActor({ role: "admin" });
    const a = await createActor({ permissions: ["additionals_update"] });
    const { project } = await createAdditional({ creator: a });

    expect((await as(lector).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [a.user.id] })).status).toBe(401);
    expect((await as(admin).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [a.user.id] })).status).toBe(200);
  });
});

describe("POST /additionals — asignación en el alta", () => {
  it("con responsables deja el evento assigned y avisa", async () => {
    const actor = await createActor({ permissions: ["additionals_write", "additionals_update"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const client = await createClient();

    const res = await as(actor).post("/additionals").send({
      name: "Adicional con responsable", client_id: client.id, assignee_ids: [a.user.id], assignment_comment: "Cargá los materiales",
    });

    expect(res.status).toBe(201);
    expect(res.body.data.budgetAssignees.map((u) => u.id)).toEqual([a.user.id]);
    const [log] = await logsOf({ id: res.body.data.id });
    expect(log.event).toBe("assigned");
    expect(log.comment).toBe("Cargá los materiales");
    const [notif] = await waitForNotifications({ type: "additional_assigned" }, 1);
    expect(notif.user_id).toBe(a.user.id);
  });

  it("sin responsables se crea como siempre, sin evento", async () => {
    const actor = await createActor({ permissions: ["additionals_write"] });
    const client = await createClient();

    const res = await as(actor).post("/additionals").send({ name: "Adicional sin responsable", client_id: client.id });

    expect(res.status).toBe(201);
    expect(res.body.data.budgetAssignees).toEqual([]);
    expect(await db.AdditionalAssignmentLog.count()).toBe(0);
  });

  it("asignar en el alta sin additionals_update da 403 y no crea nada", async () => {
    const actor = await createActor({ permissions: ["additionals_write"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const client = await createClient();

    const res = await as(actor).post("/additionals").send({ name: "Sin permiso de asignar", client_id: client.id, assignee_ids: [a.user.id] });

    expect(res.status).toBe(403);
    expect(await db.Project.count({ where: { name: "Sin permiso de asignar" } })).toBe(0);
  });

  it("un responsable inválido revierte el alta entera", async () => {
    const actor = await createActor({ permissions: ["additionals_write", "additionals_update"] });
    const sinPermiso = await createActor({ permissions: [] });
    const client = await createClient();

    const res = await as(actor).post("/additionals").send({ name: "No debería existir", client_id: client.id, assignee_ids: [sinPermiso.user.id] });

    expect(res.status).toBe(400);
    expect(await db.Project.count({ where: { name: "No debería existir" } })).toBe(0);
    expect(await db.Budget.count({ where: { title: "No debería existir" } })).toBe(0);
  });
});

describe("PUT /additionals/:id/finish — evento en la bitácora", () => {
  it("deja el evento finished con comentario y destinatarios, y el comentario va en el aviso", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const gerente = await createActor({ permissions: ["budgets_send"] });
    const { project } = await createAdditional({ creator: actor });

    const res = await as(actor).put(`/additionals/${project.id}/finish`).send({ assignee_ids: [gerente.user.id], comment: "Faltan 2 caños" });

    expect(res.status).toBe(200);
    const [log] = await logsOf(project);
    expect(log.event).toBe("finished");
    expect(log.comment).toBe("Faltan 2 caños");
    expect(sortedIds(log.recipients)).toEqual([gerente.user.id]);
    const [notif] = await waitForNotifications({ type: "additional_finished" }, 1);
    expect(notif.body).toBe(`${project.code}: Faltan 2 caños`);
  });

  it("un comentario demasiado largo da 400 y no finaliza", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const gerente = await createActor({ permissions: ["budgets_send"] });
    const { project } = await createAdditional({ creator: actor });

    const res = await as(actor).put(`/additionals/${project.id}/finish`).send({ assignee_ids: [gerente.user.id], comment: "x".repeat(1001) });

    expect(res.status).toBe(400);
    expect((await db.Project.findByPk(project.id)).status).toBe("active");
  });
});

describe("GET /additionals/:id/history", () => {
  it("mezcla los eventos del log y de los presupuestos, del más nuevo al más viejo", async () => {
    const actor = await createActor({ permissions: ["additionals_update", "additionals_read"] });
    const { project, budget, client } = await createAdditional({ creator: actor });
    await db.AdditionalAssignmentLog.create({ project_id: project.id, event: "assigned", changed_by: actor.user.id, changed_at: new Date("2026-11-02T10:00:00Z"), comment: "uno" });
    await budget.update({ status: "rejected", sent_at: new Date("2026-11-03T10:00:00Z"), rejected_at: new Date("2026-11-04T10:00:00Z"), rejection_reason: "Caro" });
    await createBudget({ clientId: client.id, createdBy: actor.user.id, project_id: project.id, status: "approved", sent_at: new Date("2026-11-06T10:00:00Z"), approved_at: new Date("2026-11-07T10:00:00Z") });
    await db.AdditionalAssignmentLog.create({ project_id: project.id, event: "finished", changed_by: actor.user.id, changed_at: new Date("2026-11-05T10:00:00Z") });

    const res = await as(actor).get(`/additionals/${project.id}/history`);

    expect(res.status).toBe(200);
    expect(res.body.data.map((e) => e.event)).toEqual(["budget_approved", "budget_sent", "finished", "budget_rejected", "budget_sent", "assigned"]);
    const rejected = res.body.data.find((e) => e.event === "budget_rejected");
    expect(rejected.comment).toBe("Caro");
    expect(rejected.budget.id).toBe(budget.id);
    const assigned = res.body.data.find((e) => e.event === "assigned");
    expect(assigned.source).toBe("additional");
    expect(assigned.actor.id).toBe(actor.user.id);
  });

  it("pide additionals_read y da 404 si no es un adicional", async () => {
    const sinPermiso = await createActor({ permissions: [] });
    const lector = await createActor({ permissions: ["additionals_read"] });
    const admin = await createActor({ role: "admin" });
    const { project } = await createAdditional({ creator: lector });

    expect((await as(sinPermiso).get(`/additionals/${project.id}/history`)).status).toBe(401);
    expect((await as(lector).get(`/additionals/${project.id}/history`)).status).toBe(200);
    expect((await as(admin).get(`/additionals/${project.id}/history`)).status).toBe(200);
    expect((await as(lector).get("/additionals/999999/history")).status).toBe(404);
  });
});

describe("GET /additionals — assigned_to_me y last_assignment", () => {
  it("assigned_to_me trae solo los en curso de los que soy responsable, con todos los responsables", async () => {
    const yo = await createActor({ permissions: ["additionals_update", "additionals_read"] });
    const otro = await createActor({ permissions: ["additionals_update"] });
    const { project: mio } = await createAdditional({ creator: yo });
    const { project: ajeno } = await createAdditional({ creator: yo });
    const { project: pausado } = await createAdditional({ creator: yo, status: "paused" });
    await as(otro).put(`/additionals/${mio.id}/assign`).send({ assignee_ids: [yo.user.id, otro.user.id], comment: "Mirá esto" });
    await as(yo).put(`/additionals/${ajeno.id}/assign`).send({ assignee_ids: [otro.user.id] });
    await as(otro).put(`/additionals/${pausado.id}/assign`).send({ assignee_ids: [yo.user.id] });

    const res = await as(yo).get("/additionals?assigned_to_me=true");

    expect(res.status).toBe(200);
    expect(res.body.data.map((r) => r.id).sort((a, b) => a - b)).toEqual([mio.id, pausado.id].sort((a, b) => a - b));
    const row = res.body.data.find((r) => r.id === mio.id);
    expect(row.budgetAssignees).toHaveLength(2);
    expect(row.last_assignment).toMatchObject({ event: "assigned", comment: "Mirá esto", from: { id: otro.user.id } });
  });

  it("last_assignment es el último assigned/reassigned (no el finished) y null sin asignaciones, en una sola query", async () => {
    const actor = await createActor({ permissions: ["additionals_update", "additionals_read"] });
    const a = await createActor({ permissions: ["additionals_update"] });
    const gerente = await createActor({ permissions: ["budgets_send"] });
    const { project } = await createAdditional({ creator: actor });
    const { project: sinAsignar } = await createAdditional({ creator: actor });
    await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [actor.user.id] });
    await as(actor).put(`/additionals/${project.id}/assign`).send({ assignee_ids: [a.user.id], comment: "segunda" });
    await as(actor).put(`/additionals/${project.id}/finish`).send({ assignee_ids: [gerente.user.id] });

    const spy = jest.spyOn(db.AdditionalAssignmentLog, "findAll");
    const res = await as(actor).get("/additionals?include_closed=true");
    const calls = spy.mock.calls.length;
    spy.mockRestore();

    expect(calls).toBe(1);
    const row = res.body.data.find((r) => r.id === project.id);
    expect(row.last_assignment).toMatchObject({ event: "reassigned", comment: "segunda" });
    expect(res.body.data.find((r) => r.id === sinAsignar.id).last_assignment).toBeNull();
  });
});

describe("GET /lookup/additional-assignees", () => {
  it("devuelve solo id y nombre de quien tiene additionals_update o admin_granted", async () => {
    const pedidor = await createActor({ permissions: [] });
    const editor = await createActor({ permissions: ["additionals_update"] });
    const admin = await createActor({ role: "admin" });

    const res = await as(pedidor).get("/lookup/additional-assignees");

    expect(res.status).toBe(200);
    const ids = res.body.data.map((u) => u.id);
    expect(ids).toEqual(expect.arrayContaining([editor.user.id, admin.user.id]));
    expect(ids).not.toContain(pedidor.user.id);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(["id", "lastname", "name"]);
  });
});

describe("backfillFinishedEvents (migración 20261202100003)", () => {
  it("crea un finished por adicional ya notificado con sus responsables, y es idempotente", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const gerente = await createActor({ permissions: ["budgets_send"] });
    const notifiedAt = new Date("2026-11-10T12:00:00Z");
    const { project } = await createAdditional({ creator: actor, status: "completed", finish_notified_at: notifiedAt, finish_notified_by: actor.user.id });
    await project.setBudgetAssignees([gerente.user.id]);
    const { project: sinNotificar } = await createAdditional({ creator: actor });

    const qi = db.sequelize.getQueryInterface();
    await backfillMigration.backfillFinishedEvents(qi);
    await backfillMigration.backfillFinishedEvents(qi);

    const logs = await logsOf(project);
    expect(logs).toHaveLength(1);
    expect(logs[0].event).toBe("finished");
    expect(logs[0].comment).toBeNull();
    expect(logs[0].changed_by).toBe(actor.user.id);
    expect(new Date(logs[0].changed_at).getTime()).toBe(notifiedAt.getTime());
    expect(sortedIds(logs[0].recipients)).toEqual([gerente.user.id]);
    expect(await logsOf(sinNotificar)).toHaveLength(0);
  });

  it("no duplica si el adicional ya tiene un finished real", async () => {
    const actor = await createActor({ permissions: ["additionals_update"] });
    const gerente = await createActor({ permissions: ["budgets_send"] });
    const { project } = await createAdditional({ creator: actor });
    await as(actor).put(`/additionals/${project.id}/finish`).send({ assignee_ids: [gerente.user.id], comment: "real" });

    await backfillMigration.backfillFinishedEvents(db.sequelize.getQueryInterface());

    const logs = await logsOf(project);
    expect(logs).toHaveLength(1);
    expect(logs[0].comment).toBe("real");
  });
});
