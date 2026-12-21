"use strict";
// "Facturar un % del total del presupuesto" (PLAN_ANTICIPO_ACTUALIZACION.md etapa 4, FLOWS.md §112): marca `total_percent` en las líneas, validación en conjunto,
// resumen `totals` y que el resto de la facturación siga igual. R2 simulado.
jest.mock("../../helpers/r2Storage", () => ({
  ...jest.requireActual("../../helpers/r2Storage"),
  uploadToR2: jest.fn(async (file, folder) => `https://files.test/${folder}/${file.originalname}`),
  deleteFromR2: jest.fn(async () => {}),
}));

const db = require("../../models");
const { todayInArgentina } = require("../../helpers/argentinaDate");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget, createBudgetItemType, createMaterialUnit } = require("../factories/budget");

const TODAY = todayInArgentina();
const PERMS = ["invoices_read", "invoices_write", "invoices_update", "invoices_delete", "invoices_correct"];
const MATERIALS = 6000000;
const LABOR = 14000000;
let invoiceNumber = 1000;

// 6 M de materiales + 14 M de mano de obra = 20 M (el ejemplo del plan).
async function setup({ materials = MATERIALS, labor = LABOR } = {}) {
  const actor = await createActor({ permissions: PERMS });
  const client = await createClient();
  const budget = await createBudget({ clientId: client.id, createdBy: actor.user.id, status: "approved", approved_at: new Date() });
  const itemType = await createBudgetItemType();
  const unit = await createMaterialUnit();
  if (labor) await db.BudgetLaborLine.create({ budget_id: budget.id, budget_item_type_id: itemType.id, quantity: 10, unit_price: labor / 10, estimated_total: labor, currency: "ARS" });
  if (materials) await db.BudgetMaterialItem.create({ budget_id: budget.id, description: "Caños", quantity: 1, material_unit_id: unit.id, unit_price: materials, total_price: materials, currency: "ARS" });
  return { actor, client, budget };
}

const post = (actor, body) => as(actor).post("/invoices").send({
  voucher_type: "A", pos_number: 1, number: ++invoiceNumber, issue_date: TODAY, currency: "ARS", iva_rate: 21, ...body,
});
const split = (budget, materials, labor, total_percent, extra = {}) => [
  ...(materials ? [{ budget_id: budget.id, concept: "materials", net_amount: materials, total_percent, ...extra }] : []),
  ...(labor ? [{ budget_id: budget.id, concept: "labor", net_amount: labor, total_percent, ...extra }] : []),
];
// Cuerpo de una corrección de factura manual (PUT): trae los datos de cabecera además de las líneas.
const correction = (invoice, budget, lines) => ({ voucher_type: "A", pos_number: 1, number: invoice.number, issue_date: TODAY, currency: "ARS", iva_rate: 21, budget_id: budget.id, lines });
const detail = (actor, budget) => as(actor).get(`/invoices/billables/${budget.id}`).then((r) => r.body.data);

describe("alta con líneas marcadas como % del total", () => {
  it("50% de 6 M + 14 M: 6 M de materiales y 4 M de mano de obra, las dos con la marca", async () => {
    const { actor, budget } = await setup();
    const res = await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) });
    expect(res.status).toBe(201);
    const lines = res.body.data.lines;
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.concept === "materials")).toMatchObject({ net_amount: 6000000, percent: 100, total_percent: 50 });
    expect(lines.find((l) => l.concept === "labor")).toMatchObject({ net_amount: 4000000, percent: expect.closeTo(28.5714, 3), total_percent: 50 });
    expect(res.body.data.net_amount).toBe(10000000);
  });

  it("una segunda factura del 25% cae entera en mano de obra, porque materiales ya no tiene saldo", async () => {
    const { actor, budget } = await setup();
    await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) });
    const res = await post(actor, { budget_id: budget.id, lines: split(budget, 0, 5000000, 25) });
    expect(res.status).toBe(201);
    expect(res.body.data.lines).toHaveLength(1);
    expect(res.body.data.lines[0]).toMatchObject({ concept: "labor", net_amount: 5000000, total_percent: 25 });
  });

  it("las líneas sin marca (facturar por concepto) siguen funcionando igual", async () => {
    const { actor, budget } = await setup();
    const res = await post(actor, { budget_id: budget.id, lines: [{ concept: "materials", percent: 100 }, { concept: "labor", percent: 10 }] });
    expect(res.status).toBe(201);
    expect(res.body.data.lines.every((l) => l.total_percent === null)).toBe(true);
  });

  it("el resumen del detalle suma `totals` por moneda: total, facturado, saldo y % facturado", async () => {
    const { actor, budget } = await setup();
    let d = await detail(actor, budget);
    expect(d.billing.totals.ARS).toEqual({ base: 20000000, billed: 0, balance: 20000000, billed_percent: 0 });
    await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) });
    d = await detail(actor, budget);
    expect(d.billing.totals.ARS).toEqual({ base: 20000000, billed: 10000000, balance: 10000000, billed_percent: 50 });
    expect(d.billing.totals.USD).toEqual({ base: 0, billed: 0, balance: 0, billed_percent: 0 });
  });
});

describe("validación en conjunto de la marca", () => {
  const expect400 = async (res, message) => {
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
  };

  it("rechaza si la suma no es el % del total (se editó un monto a mano)", async () => {
    const { actor, budget } = await setup();
    await expect400(await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 3000000, 50) }), /no suman el 50% del total/);
  });

  it("rechaza si las líneas del presupuesto traen un % distinto entre sí", async () => {
    const { actor, budget } = await setup();
    const lines = [
      { budget_id: budget.id, concept: "materials", net_amount: 6000000, total_percent: 50 },
      { budget_id: budget.id, concept: "labor", net_amount: 4000000, total_percent: 40 },
    ];
    await expect400(await post(actor, { budget_id: budget.id, lines }), /mismo porcentaje/);
  });

  it("rechaza una línea marcada y otra sin marca del mismo presupuesto", async () => {
    const { actor, budget } = await setup();
    const lines = [
      { budget_id: budget.id, concept: "materials", net_amount: 6000000, total_percent: 50 },
      { budget_id: budget.id, concept: "labor", net_amount: 4000000 },
    ];
    await expect400(await post(actor, { budget_id: budget.id, lines }), /mismo porcentaje/);
  });

  it("rechaza una línea marcada sin su par cuando el otro concepto todavía tiene saldo", async () => {
    const { actor, budget } = await setup();
    // 50% del total son 10 M: con solo la mano de obra (4 M) no cierra, y materiales (6 M) tiene saldo.
    await expect400(await post(actor, { budget_id: budget.id, lines: split(budget, 0, 4000000, 50) }), /no suman el 50% del total/);
  });

  it.each([["0", 0], ["más de 100", 120], ["negativo", -5]])("rechaza un % del total %s", async (_label, value) => {
    const { actor, budget } = await setup();
    await expect400(await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, value) }), /mayor a 0 y hasta 100/);
  });

  it("el saldo por concepto sigue mandando: no deja facturar más materiales de los que quedan", async () => {
    const { actor, budget } = await setup();
    await post(actor, { budget_id: budget.id, lines: [{ concept: "materials", percent: 60 }] });
    // Quedan 2,4 M de materiales; el 50% pide 6 M.
    await expect400(await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) }), /supera el saldo disponible/);
  });

  it("una OC con monto limita: la línea no puede pasarse del saldo de la OC", async () => {
    const { actor, budget } = await setup();
    const oc = (await as(actor).post("/invoices/purchase-orders").send({ budget_id: budget.id, number: "OC-1", date: "2026-11-10", amount: 5000000 })).body.data;
    const res = await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50, { purchase_order_id: oc.id }) });
    await expect400(res, /supera el saldo de la OC/);
  });

  it("con OC, el reparto cabe y queda la OC en cada línea", async () => {
    const { actor, budget } = await setup();
    const oc = (await as(actor).post("/invoices/purchase-orders").send({ budget_id: budget.id, number: "OC-1", date: "2026-11-10", amount: 12000000 })).body.data;
    const res = await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50, { purchase_order_id: oc.id }) });
    expect(res.status).toBe(201);
    expect(res.body.data.lines.map((l) => l.purchase_order_id)).toEqual([oc.id, oc.id]);
  });

  it("una factura de dos presupuestos se valida presupuesto por presupuesto", async () => {
    const { actor, client, budget } = await setup();
    const other = await createBudget({ clientId: client.id, createdBy: actor.user.id, status: "approved", approved_at: new Date() });
    const itemType = await createBudgetItemType();
    await db.BudgetLaborLine.create({ budget_id: other.id, budget_item_type_id: itemType.id, quantity: 10, unit_price: 10000, estimated_total: 100000, currency: "ARS" });
    // El presupuesto A al 50% marcado; el B por concepto, sin marca: cada uno cumple lo suyo.
    const ok = await post(actor, { lines: [...split(budget, 6000000, 4000000, 50), { budget_id: other.id, concept: "labor", percent: 10 }] });
    expect(ok.status).toBe(201);
  });
});

describe("corregir, anular y notas de crédito", () => {
  it("al corregir la factura se puede cambiar el % (siempre que el reparto cierre)", async () => {
    const { actor, budget } = await setup();
    const created = (await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) })).body.data;
    // 30% = 6 M: todo materiales.
    const res = await as(actor).put(`/invoices/${created.id}`).send(correction(created, budget, split(budget, 6000000, 0, 30)));
    expect(res.status).toBe(200);
    expect(res.body.data.lines).toHaveLength(1);
    expect(res.body.data.lines[0]).toMatchObject({ concept: "materials", net_amount: 6000000, total_percent: 30 });
  });

  it("al corregir, un monto tocado a mano con la marca puesta se rechaza", async () => {
    const { actor, budget } = await setup();
    const created = (await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) })).body.data;
    const res = await as(actor).put(`/invoices/${created.id}`).send(correction(created, budget, split(budget, 6000000, 3500000, 50)));
    expect(res.status).toBe(400);
  });

  it("anular la factura libera el saldo: el mismo 50% se puede volver a facturar", async () => {
    const { actor, budget } = await setup();
    const created = (await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) })).body.data;
    expect((await detail(actor, budget)).billing.totals.ARS.billed).toBe(10000000);
    expect((await as(actor).put(`/invoices/${created.id}/cancel`).send({ reason: "Error" })).status).toBe(200);
    expect((await detail(actor, budget)).billing.totals.ARS.billed).toBe(0);
    expect((await post(actor, { budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50) })).status).toBe(201);
  });

  it("una nota de crédito no hereda la marca de las líneas que acredita", async () => {
    const { actor, budget } = await setup();
    const pos = await db.CompanyPointOfSale.create({ number: 3, usage_description: "Obras", type: "web_service" });
    const draft = (await as(actor).post("/invoices").send({
      source: "arca", cbte_tipo: 1, point_of_sale_id: pos.id, arca_concept: 1, issue_date: TODAY, currency: "ARS", iva_rate: 21,
      budget_id: budget.id, lines: split(budget, 6000000, 4000000, 50),
    })).body.data;
    await db.Invoice.update({ arca_status: "authorized", number: ++invoiceNumber, cae: "76123456789012", pos_number: 3 }, { where: { id: draft.id } });
    const original = (await as(actor).get(`/invoices/${draft.id}`)).body.data;

    const note = await as(actor).post("/invoices").send({
      source: "arca", kind: "credit_note", associated_invoice_id: original.id, issue_date: TODAY, notes: "Devolución",
      lines: original.lines.map((l) => ({ credits_line_id: l.id, percent: 50 })),
    });
    expect(note.status).toBe(201);
    expect(note.body.data.lines.every((l) => l.total_percent === null)).toBe(true);
  });
});
