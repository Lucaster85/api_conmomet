"use strict";
// PUT /budgets/:id/print-options — unificar ítems al imprimir/exportar (FLOWS.md §97).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget } = require("../factories/budget");

async function budgetIn(actor, status = "draft") {
  const client = await createClient();
  return createBudget({ clientId: client.id, createdBy: actor.user.id, status });
}

const editor = () => createActor({ permissions: ["budgets_read", "budgets_update"] });
const setUnify = (actor, id, value) => as(actor).put(`/budgets/${id}/print-options`).send({ unify_print_items: value });
const logs = (id) => db.AuditLog.findAll({ where: { entity_type: "Budget", entity_id: id, field_changed: "unify_print_items" } });

describe("PUT /budgets/:id/print-options", () => {
  it.each(["draft", "sent", "approved"])("guarda la opción en %s sin cambiar la revisión", async (status) => {
    const actor = await editor();
    const budget = await budgetIn(actor, status);

    const res = await setUnify(actor, budget.id, true);

    expect(res.status).toBe(200);
    expect(res.body.data.unify_print_items).toBe(true);
    const reloaded = await db.Budget.findByPk(budget.id);
    expect(reloaded.unify_print_items).toBe(true);
    expect(reloaded.revision).toBe(budget.revision);
  });

  it("queda en el historial solo cuando cambia", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);

    await setUnify(actor, budget.id, true);
    await setUnify(actor, budget.id, true);
    await setUnify(actor, budget.id, false);

    expect((await logs(budget.id)).map((l) => l.new_value)).toEqual(["true", "false"]);
  });

  it("con admin_granted también puede", async () => {
    const actor = await createActor({ permissions: ["admin_granted"] });
    const budget = await budgetIn(actor);
    expect((await setUnify(actor, budget.id, true)).status).toBe(200);
  });

  it("sin budgets_update responde 401 y no cambia nada", async () => {
    const actor = await createActor({ permissions: ["budgets_read"] });
    const budget = await budgetIn(actor);

    expect((await setUnify(actor, budget.id, true)).status).toBe(401);
    expect((await db.Budget.findByPk(budget.id)).unify_print_items).toBe(false);
  });

  it("valida el valor y el presupuesto", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);

    expect((await setUnify(actor, budget.id, "true")).status).toBe(400);
    expect((await as(actor).put(`/budgets/${budget.id}/print-options`).send({})).status).toBe(400);
    expect((await setUnify(actor, 999999, true)).status).toBe(404);
  });

  it("duplicar el presupuesto conserva la opción", async () => {
    const actor = await createActor({ permissions: ["budgets_read", "budgets_write", "budgets_update"] });
    const budget = await budgetIn(actor);
    await setUnify(actor, budget.id, true);

    const res = await as(actor).post(`/budgets/${budget.id}/duplicate`).send({});

    expect(res.status).toBe(201);
    expect(res.body.data.unify_print_items).toBe(true);
  });
});
