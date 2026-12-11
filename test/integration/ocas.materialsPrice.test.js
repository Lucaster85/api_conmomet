"use strict";
// Precio general de los materiales de una OCA (FLOWS.md §99). R2 simulado: el módulo de OCAs sube archivos al aprobar.
jest.mock("../../helpers/r2Storage", () => ({
  ...jest.requireActual("../../helpers/r2Storage"),
  uploadToR2: jest.fn(async (file, folder) => `https://files.test/${folder}/${file.originalname}`),
  deleteFromR2: jest.fn(async () => {}),
}));

const db = require("../../models");
const { todayInArgentina } = require("../../helpers/argentinaDate");
const { createActor, as } = require("../helpers/auth");
const { createClient, createMaterialUnit } = require("../factories/budget");

let counter = 0;
const PRICES = ["ocas_read", "ocas_update", "budget_prices_read"];

async function setup() {
  const client = await createClient();
  const creator = await createActor({ role: "admin" });
  const project = await db.Project.create({ code: `P-MAT-${++counter}`, name: "Planta", client_id: client.id, created_by: creator.user.id });
  return { client, project };
}

async function createOca(ctx, { materials = 1, ...overrides } = {}) {
  const oca = await db.Oca.create({
    number: `OCA-MAT-${++counter}`, type: "man_hours", date: todayInArgentina(), client_id: ctx.client.id, project_id: ctx.project.id,
    status: "aprobado", requires_budget: true, hourly_rate: 10000, ...overrides,
  });
  await db.OcaLine.create({ oca_id: oca.id, project_id: ctx.project.id, date: "2026-12-01", regular_hours: 8, type: oca.type });
  const unit = await createMaterialUnit();
  for (let i = 0; i < materials; i += 1) {
    await db.OcaMaterialItem.create({ oca_id: oca.id, description: `Caño ${i + 1}`, quantity: 5, material_unit_id: unit.id });
  }
  return oca;
}

const put = (actor, oca, body) => as(actor).put(`/ocas/${oca.id}/materials-price`).send(body);

describe("PUT /ocas/:id/materials-price", () => {
  it("guarda el precio con margen en porcentaje y devuelve el total", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx);
    const res = await put(actor, oca, { materials_cost: 100000, margin_type: "percent", margin_value: 20 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ materials_margin_type: "percent", materials_margin: 20000, materials_total: 120000 });
    expect(Number(res.body.data.materials_cost)).toBe(100000);
    expect((await oca.reload()).budget_status).toBe("pendiente");
  });

  it("guarda el margen como monto y deja el tipo para mostrarlo igual al reabrir", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx);
    const res = await put(actor, oca, { materials_cost: 100000, margin_type: "amount", margin_value: 50000 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ materials_margin_type: "amount", materials_margin: 50000, materials_total: 150000 });
    expect(Number(res.body.data.materials_margin_value)).toBe(50000);
  });

  it("permite margen cero", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx);
    const res = await put(actor, oca, { materials_cost: 8000, margin_type: "percent", margin_value: 0 });
    expect(res.status).toBe(200);
    expect(res.body.data.materials_total).toBe(8000);
  });

  it("sin budget_prices_read se rechaza (403), con ocas_update pero sin precios", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: ["ocas_read", "ocas_update"] });
    const oca = await createOca(ctx);
    expect((await put(actor, oca, { materials_cost: 1, margin_type: "percent", margin_value: 0 })).status).toBe(403);
  });

  it("sin ocas_update se rechaza (401) y con admin_granted pasa", async () => {
    const ctx = await setup();
    const oca = await createOca(ctx);
    const reader = await createActor({ permissions: ["ocas_read", "budget_prices_read"] });
    expect((await put(reader, oca, { materials_cost: 1, margin_type: "percent", margin_value: 0 })).status).toBe(401);
    const admin = await createActor({ role: "admin" });
    expect((await put(admin, oca, { materials_cost: 1000, margin_type: "percent", margin_value: 10 })).status).toBe(200);
  });

  it("rechaza una OCA de grúa", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx, { type: "crane_hours" });
    const res = await put(actor, oca, { materials_cost: 1000, margin_type: "percent", margin_value: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/horas hombre/);
  });

  it("rechaza una OCA sin materiales cargados", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx, { materials: 0 });
    const res = await put(actor, oca, { materials_cost: 1000, margin_type: "percent", margin_value: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no tiene materiales/);
  });

  it.each(["presentado", "aprobado"])("no deja modificarlo con el presupuesto %s", async (budget_status) => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx, { budget_status });
    const res = await put(actor, oca, { materials_cost: 1000, margin_type: "percent", margin_value: 0 });
    expect(res.status).toBe(400);
  });

  it("valida precio, tipo y margen", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx);
    expect((await put(actor, oca, { margin_type: "percent", margin_value: 10 })).status).toBe(400);
    expect((await put(actor, oca, { materials_cost: 0, margin_type: "percent", margin_value: 10 })).status).toBe(400);
    expect((await put(actor, oca, { materials_cost: -5, margin_type: "percent", margin_value: 10 })).status).toBe(400);
    expect((await put(actor, oca, { materials_cost: 1000, margin_type: "otro", margin_value: 10 })).status).toBe(400);
    expect((await put(actor, oca, { materials_cost: 1000, margin_type: "amount", margin_value: -1 })).status).toBe(400);
    expect((await put(actor, oca, { materials_cost: 1000, margin_type: "amount", margin_value: "abc" })).status).toBe(400);
  });

  it("una OCA facturada queda congelada (409)", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const admin = await createActor({ role: "admin" });
    const oca = await createOca(ctx, { requires_budget: false, materials: 0 });
    const inv = await as(admin).post("/invoices").send({
      voucher_type: "A", pos_number: 1, number: 9100 + counter, issue_date: todayInArgentina(), currency: "ARS", iva_rate: 21, lines: [{ oca_id: oca.id }],
    });
    expect(inv.status).toBe(201);
    const res = await put(actor, oca, { materials_cost: 1000, margin_type: "percent", margin_value: 0 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("oca_billed");
  });
});

describe("presentar el presupuesto de la OCA", () => {
  it("con materiales y sin precio de materiales no deja presentar", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx);
    const res = await as(actor).put(`/ocas/${oca.id}/budget/present`).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/precio de los materiales/);
  });

  it("con materiales y precio cargado deja presentar", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx);
    await put(actor, oca, { materials_cost: 50000, margin_type: "percent", margin_value: 10 });
    expect((await as(actor).put(`/ocas/${oca.id}/budget/present`).send({})).status).toBe(200);
  });

  it("sin materiales no pide el precio", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx, { materials: 0 });
    expect((await as(actor).put(`/ocas/${oca.id}/budget/present`).send({})).status).toBe(200);
  });
});

describe("GET /ocas", () => {
  it("trae el precio, el margen y el total de materiales con budget_prices_read", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: PRICES });
    const oca = await createOca(ctx, { materials_cost: 100000, materials_margin_type: "percent", materials_margin_value: 20 });
    const row = (await as(actor).get("/ocas")).body.data.find((o) => o.id === oca.id);
    expect(row).toMatchObject({ materials_margin_type: "percent", materials_margin: 20000, materials_total: 120000 });
  });

  it("omite el precio de materiales sin budget_prices_read", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: ["ocas_read"] });
    const oca = await createOca(ctx, { materials_cost: 100000, materials_margin_type: "percent", materials_margin_value: 20 });
    const row = (await as(actor).get("/ocas")).body.data.find((o) => o.id === oca.id);
    expect(row.id).toBe(oca.id);
    for (const key of ["materials_cost", "materials_margin_type", "materials_margin_value", "materials_margin", "materials_total"]) {
      expect(row).not.toHaveProperty(key);
    }
  });

  it("también lo omite en las respuestas que devuelven una sola OCA (agregar un material)", async () => {
    const ctx = await setup();
    const actor = await createActor({ permissions: ["ocas_read", "ocas_write"] });
    const oca = await createOca(ctx, { status: "pendiente", materials_cost: 100000, materials_margin_type: "percent", materials_margin_value: 20 });
    const unit = await createMaterialUnit();
    const res = await as(actor).post(`/ocas/${oca.id}/materials`).send({ description: "Chapa", quantity: 2, material_unit_id: unit.id });
    expect(res.status).toBe(201);
    expect(res.body.data).not.toHaveProperty("materials_cost");
  });
});
