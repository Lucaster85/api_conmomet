"use strict";
// Carga masiva de "Recibo / Depósito" (FLOWS.md §89, Etapa 3): siempre agrega un depósito nuevo
// por liquidación, todo en una transacción — si una liquidación no corresponde, no se crea nada.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let seq = 0;

async function createPeriod() {
  // Índice único (type, year, month): cada test usa un mes/año propio.
  seq += 1;
  return db.PayPeriod.create({
    start_date: "2026-10-01",
    end_date: "2026-10-15",
    type: "first_half",
    month: ((seq - 1) % 12) + 1,
    year: 3000 + seq,
  });
}

async function createEntry(period, { gross = 100000, status = "draft", lastname = "Pérez" } = {}) {
  const n = Math.floor(Math.random() * 900000);
  const employee = await db.Employee.create({
    name: "Juan",
    lastname,
    dni: String(30000000 + n),
    cuil: String(20300000000 + n),
    hire_date: "2026-01-01",
    hourly_rate: 1000,
  });
  return db.PayrollEntry.create({
    employee_id: employee.id,
    pay_period_id: period.id,
    status,
    regular_amount: gross,
    overtime_50_amount: 0,
    overtime_100_amount: 0,
    gross_amount: gross,
    net_amount: gross,
    advances_deducted: 0,
    loan_installments_deducted: 0,
  });
}

const depositsOf = (entryIds) =>
  db.PayrollAdjustment.count({ where: { payroll_entry_id: entryIds, type: "deposit" } });

describe("POST /payroll-adjustments/bulk-deposits", () => {
  it("crea un depósito por liquidación, recalcula el neto y audita cada uno", async () => {
    const period = await createPeriod();
    const entries = await Promise.all([
      createEntry(period, { gross: 100000 }),
      createEntry(period, { gross: 200000 }),
      createEntry(period, { gross: 300000 }),
    ]);
    const actor = await createActor({ permissions: ["payroll_adjustments_write"] });

    const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({
      pay_period_id: period.id,
      label: "  Depósito banco  ",
      items: [
        { payroll_entry_id: entries[0].id, amount: 10000 },
        { payroll_entry_id: entries[1].id, amount: 20000.5 },
        { payroll_entry_id: entries[2].id, amount: 30000 },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ created: 3, total: 60000.5 });

    const ids = entries.map((e) => e.id);
    const adjustments = await db.PayrollAdjustment.findAll({ where: { payroll_entry_id: ids } });
    expect(adjustments).toHaveLength(3);
    adjustments.forEach((a) => {
      expect(a.type).toBe("deposit");
      expect(a.label).toBe("Depósito banco");
      expect(a.is_auto).toBe(false);
      expect(a.created_by).toBe(actor.user.id);
    });

    await Promise.all(entries.map((e) => e.reload()));
    expect(Number(entries[0].net_amount)).toBe(90000);
    expect(Number(entries[1].net_amount)).toBe(179999.5);
    expect(Number(entries[2].net_amount)).toBe(270000);
    expect(Number(entries[0].gross_amount)).toBe(100000);

    const audits = await db.AuditLog.findAll({
      where: { entity_type: "PayrollAdjustment", entity_id: adjustments.map((a) => a.id), action: "create" },
    });
    expect(audits).toHaveLength(3);
    audits.forEach((a) => expect(a.context).toMatchObject({ type: "deposit", bulk: true, label: "Depósito banco" }));
  });

  it("suma a un depósito existente, no lo reemplaza", async () => {
    const period = await createPeriod();
    const entry = await createEntry(period, { gross: 100000 });
    const actor = await createActor({ permissions: ["payroll_adjustments_write"] });

    await as(actor).post("/payroll-adjustments").send({
      payroll_entry_id: entry.id, label: "Depósito", amount: 30000, type: "deposit",
    });
    const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({
      pay_period_id: period.id, label: "Depósito", items: [{ payroll_entry_id: entry.id, amount: 20000 }],
    });
    expect(res.status).toBe(201);

    expect(await depositsOf([entry.id])).toBe(2);
    await entry.reload();
    expect(Number(entry.net_amount)).toBe(50000);
  });

  it("400 y nada creado si una liquidación es de otra quincena", async () => {
    const period = await createPeriod();
    const other = await createPeriod();
    const ok = await createEntry(period);
    const foreign = await createEntry(other, { lastname: "Gómez" });
    const actor = await createActor({ permissions: ["payroll_adjustments_write"] });

    const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({
      pay_period_id: period.id,
      label: "Depósito",
      items: [
        { payroll_entry_id: ok.id, amount: 1000 },
        { payroll_entry_id: foreign.id, amount: 1000 },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("Gómez");
    expect(await depositsOf([ok.id, foreign.id])).toBe(0);
    await ok.reload();
    expect(Number(ok.net_amount)).toBe(100000);
  });

  it.each(["confirmed", "paid"])("400 y nada creado si una liquidación está %s", async (status) => {
    const period = await createPeriod();
    const draft = await createEntry(period);
    const closed = await createEntry(period, { status, lastname: "López" });
    const actor = await createActor({ permissions: ["payroll_adjustments_write"] });

    const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({
      pay_period_id: period.id,
      label: "Depósito",
      items: [
        { payroll_entry_id: draft.id, amount: 1000 },
        { payroll_entry_id: closed.id, amount: 1000 },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("López");
    expect(await depositsOf([draft.id, closed.id])).toBe(0);
  });

  it("400 si una liquidación no existe", async () => {
    const period = await createPeriod();
    const entry = await createEntry(period);
    const actor = await createActor({ permissions: ["payroll_adjustments_write"] });

    const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({
      pay_period_id: period.id,
      label: "Depósito",
      items: [{ payroll_entry_id: entry.id, amount: 1000 }, { payroll_entry_id: 99999999, amount: 1000 }],
    });
    expect(res.status).toBe(400);
    expect(await depositsOf([entry.id])).toBe(0);
  });

  describe("validaciones del pedido", () => {
    let period;
    let entry;
    let actor;
    beforeEach(async () => {
      period = await createPeriod();
      entry = await createEntry(period);
      actor = await createActor({ permissions: ["payroll_adjustments_write"] });
    });

    const cases = [
      ["importe en cero", () => ({ label: "Depósito", items: [{ payroll_entry_id: entry.id, amount: 0 }] })],
      ["importe negativo", () => ({ label: "Depósito", items: [{ payroll_entry_id: entry.id, amount: -10 }] })],
      ["importe no numérico", () => ({ label: "Depósito", items: [{ payroll_entry_id: entry.id, amount: "abc" }] })],
      ["descripción vacía", () => ({ label: "   ", items: [{ payroll_entry_id: entry.id, amount: 100 }] })],
      ["descripción de más de 150", () => ({ label: "x".repeat(151), items: [{ payroll_entry_id: entry.id, amount: 100 }] })],
      ["sin ítems", () => ({ label: "Depósito", items: [] })],
      ["liquidación repetida", () => ({
        label: "Depósito",
        items: [{ payroll_entry_id: entry.id, amount: 100 }, { payroll_entry_id: entry.id, amount: 200 }],
      })],
    ];

    it.each(cases)("400 con %s", async (_name, build) => {
      const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({ pay_period_id: period.id, ...build() });
      expect(res.status).toBe(400);
      expect(await depositsOf([entry.id])).toBe(0);
    });

    it("400 sin quincena", async () => {
      const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({
        label: "Depósito", items: [{ payroll_entry_id: entry.id, amount: 100 }],
      });
      expect(res.status).toBe(400);
    });
  });

  it("admin (admin_granted) puede cargar sin el permiso explícito", async () => {
    const period = await createPeriod();
    const entry = await createEntry(period);
    const admin = await createActor({ role: "admin" });

    const res = await as(admin).post("/payroll-adjustments/bulk-deposits").send({
      pay_period_id: period.id, label: "Depósito", items: [{ payroll_entry_id: entry.id, amount: 100 }],
    });
    expect(res.status).toBe(201);
    expect(await depositsOf([entry.id])).toBe(1);
  });

  // 401 y no 403: es lo que devuelve authPermission en este repo cuando falta el permiso.
  it("401 sin el permiso de ajustes", async () => {
    const period = await createPeriod();
    const entry = await createEntry(period);
    const actor = await createActor();

    const res = await as(actor).post("/payroll-adjustments/bulk-deposits").send({
      pay_period_id: period.id, label: "Depósito", items: [{ payroll_entry_id: entry.id, amount: 100 }],
    });
    expect(res.status).toBe(401);
    expect(await depositsOf([entry.id])).toBe(0);
  });
});
