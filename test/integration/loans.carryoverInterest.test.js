"use strict";
// Interés por postergación en préstamos de cuota fija (FLOWS.md §92): aplicar, anular, vista previa
// (del interés y del cambio de cuota) y cómo convive con la liquidación.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { buildInstallmentRecords } = require("../../services/loanAmortizationService");

let seq = 0;
async function createEmployee() {
  seq += 1;
  const n = 200000 + seq + Math.floor(Math.random() * 90000);
  return db.Employee.create({
    name: "Elsa", lastname: "Paz", dni: String(33000000 + n), cuil: String(20330000000 + n),
    hire_date: "2024-01-01", hourly_rate: 1000,
  });
}

// Entregado el 10/01/2026: la cuota 1 vence la 2ª quincena de enero.
async function createLoan(employee, { installments = 3, interest = 0 } = {}) {
  const amount = installments * 10000;
  const loan = await db.Loan.create({
    employee_id: employee.id, plan_type: "fixed_installments", currency: "ARS", amount,
    num_installments: installments, monthly_interest_percent: interest, installment_frequency: "biweekly",
    remaining_balance: amount, start_date: "2026-01-10", status: "active",
  });
  const { installmentAmount, records } = buildInstallmentRecords({
    loanId: loan.id, startDate: "2026-01-10", amount, monthlyInterestPercent: interest,
    numInstallments: installments, frequency: "biweekly",
  });
  await db.LoanInstallment.bulkCreate(records);
  await loan.update({ installment_amount: installmentAmount });
  return loan;
}

const createPeriod = (month, type) =>
  db.PayPeriod.create({
    start_date: `2026-${String(month).padStart(2, "0")}-${type === "first_half" ? "01" : "16"}`,
    end_date: `2026-${String(month).padStart(2, "0")}-${type === "first_half" ? "15" : "28"}`,
    type, month, year: 2026,
  });

const admin = () => createActor({
  permissions: ["loans_write", "loans_update", "loans_read", "payroll_write", "payroll_read", "payroll_adjustments_write"],
});

async function generate(actor, period, employee) {
  expect((await as(actor).post(`/payroll/${period.id}/generate`)).status).toBe(201);
  return db.PayrollEntry.findOne({ where: { pay_period_id: period.id, employee_id: employee.id } });
}

const deduct = (actor, entry, loan, amount, extra = {}) =>
  as(actor).post("/payroll-adjustments/loan-deduction")
    .send({ payroll_entry_id: entry.id, loan_id: loan.id, amount, reason: "No llega", ...extra });
const applyInterest = (actor, loan, body) => as(actor).post(`/loans/${loan.id}/apply-interest`).send(body);
const cancelInterest = (actor, loan, applicationId, reason = "Se cargó mal") =>
  as(actor).put(`/loans/${loan.id}/interest-applications/${applicationId}/cancel`).send({ reason });

const rowsOf = (loan) => db.LoanInstallment.findAll({ where: { loan_id: loan.id }, order: [["installment_number", "ASC"]] });
const queueOf = async (loan) =>
  (await rowsOf(loan)).filter((i) => i.kind === "carryover" && i.status === "scheduled")
    .map((i) => [Number(i.principal_amount), Number(i.interest_amount)]);
const applicationsOf = (loan) => db.LoanInterestApplication.findAll({ where: { loan_id: loan.id }, order: [["id", "ASC"]] });

// Préstamo de 3 cuotas de $10.000 con la primera postergada entera.
async function setup(loanOptions) {
  const employee = await createEmployee();
  const loan = await createLoan(employee, loanOptions);
  const actor = await admin();
  const period = await createPeriod(1, "second_half");
  const entry = await generate(actor, period, employee);
  expect((await deduct(actor, entry, loan, 0)).status).toBe(200);
  return { employee, loan, actor, period, entry };
}

describe("POST /loans/:id/apply-interest en cuota fija", () => {
  it("porcentaje sobre lo postergado: se suma al final como interés sin tocar el capital ni el plan", async () => {
    const { loan, actor } = await setup();

    const res = await applyInterest(actor, loan, { base_type: "deferred_balance", rate_percent: 5, notes: "Demora" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ base: 10000, interest_amount: 500, deferred_balance: 10500 });
    expect(await queueOf(loan)).toEqual([[10000, 0], [0, 500]]);
    expect(Number((await loan.reload()).remaining_balance)).toBe(30000);
    const [application] = await applicationsOf(loan);
    expect(application.base_type).toBe("deferred_balance");
    expect([Number(application.capital_before), Number(application.capital_after)]).toEqual([10000, 10500]);
    expect(application.notes).toBe("Demora");
    expect((await rowsOf(loan)).slice(1, 3).map((i) => Number(i.total_amount))).toEqual([10000, 10000]);
  });

  it("monto fijo: se puede aplicar aunque no haya nada postergado", async () => {
    const employee = await createEmployee();
    const loan = await createLoan(employee);

    const res = await applyInterest(await admin(), loan, { base_type: "fixed_amount", amount: 1500, notes: "Recargo acordado" });

    expect(res.status).toBe(200);
    expect(await queueOf(loan)).toEqual([[0, 1500]]);
    expect((await applicationsOf(loan))[0].rate_percent_used).toBeNull();
  });

  it("una cuota postergada después del interés va a continuación en la cola", async () => {
    const { employee, loan, actor } = await setup();
    await applyInterest(actor, loan, { base_type: "fixed_amount", amount: 4000, notes: "Recargo" });
    await db.sequelize.query("UPDATE LoanInterestApplications SET created_at = '2026-02-01' WHERE loan_id = ?", { replacements: [loan.id] });
    await db.sequelize.query("UPDATE LoanInstallments SET adjusted_at = '2026-01-31' WHERE loan_id = ? AND adjusted_at IS NOT NULL", { replacements: [loan.id] });
    const second = await generate(actor, await createPeriod(2, "first_half"), employee);

    await deduct(actor, second, loan, 0);

    expect(await queueOf(loan)).toEqual([[10000, 0], [6000, 4000], [4000, 0]]);
  });

  it("la liquidación cobra el interés al llegar su quincena y recién ahí completa el préstamo", async () => {
    const { employee, loan, actor } = await setup({ installments: 1 });
    await applyInterest(actor, loan, { base_type: "deferred_balance", rate_percent: 5, notes: "Demora" });
    await generate(actor, await createPeriod(2, "first_half"), employee);
    expect((await loan.reload()).status).toBe("active");

    const last = await generate(actor, await createPeriod(2, "second_half"), employee);

    expect(Number(last.loan_installments_deducted)).toBe(500);
    await loan.reload();
    expect([loan.status, Number(loan.remaining_balance)]).toEqual(["completed", 0]);
  });

  it("la vista previa muestra cómo quedaría sin guardar nada", async () => {
    const { loan, actor } = await setup();

    const res = await applyInterest(actor, loan, { base_type: "deferred_balance", rate_percent: 5, preview: true });

    expect(res.status).toBe(200);
    expect(res.body.queue.map((q) => q.total_amount)).toEqual([10000, 500]);
    expect(res.body.last_due).toEqual({ due_year: 2026, due_month: 3, due_period_type: "second_half" });
    expect(await applicationsOf(loan)).toEqual([]);
    expect(await queueOf(loan)).toEqual([[10000, 0]]);
  });

  it.each([
    ["porcentaje sin saldos postergados", { base_type: "deferred_balance", rate_percent: 5, notes: "x" }, /no tiene saldos postergados/],
    ["tasa en cero", { base_type: "deferred_balance", rate_percent: 0, notes: "x" }, /tasa/],
    ["monto fijo en cero", { base_type: "fixed_amount", amount: 0, notes: "x" }, /mayor a cero/],
    ["sin motivo", { base_type: "fixed_amount", amount: 100, notes: " " }, /motivo/],
    ["sin modo", { rate_percent: 5, notes: "x" }, /porcentaje sobre lo postergado o un monto fijo/],
  ])("rechaza %s", async (_label, body, message) => {
    const loan = await createLoan(await createEmployee());

    const res = await applyInterest(await admin(), loan, body);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(await applicationsOf(loan)).toEqual([]);
  });

  it("con un interés aplicado no se puede reprogramar el préstamo", async () => {
    const loan = await createLoan(await createEmployee());
    const actor = await admin();
    await applyInterest(actor, loan, { base_type: "fixed_amount", amount: 100, notes: "x" });

    const res = await as(actor).put(`/loans/${loan.id}/cancel`).send({ justification: "Cargado por error" });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/interés aplicado/);
  });
});

describe("PUT /loans/:id/interest-applications/:appId/cancel", () => {
  async function withInterest() {
    const context = await setup({ installments: 1 });
    await applyInterest(context.actor, context.loan, { base_type: "deferred_balance", rate_percent: 5, notes: "Demora" });
    const [application] = await applicationsOf(context.loan);
    return { ...context, application };
  }

  it("anula sin borrar, saca el interés de la cola y deja registrado quién y por qué", async () => {
    const { loan, actor, application } = await withInterest();

    const res = await cancelInterest(actor, loan, application.id);

    expect(res.status).toBe(200);
    expect(await queueOf(loan)).toEqual([[10000, 0]]);
    await application.reload();
    expect([application.status, application.cancelled_by, application.cancellation_reason])
      .toEqual(["cancelled", actor.user.id, "Se cargó mal"]);
  });

  it("no deja anular un interés que ya se empezó a cobrar", async () => {
    const employee = await createEmployee();
    const loan = await createLoan(employee, { installments: 1 });
    const actor = await admin();
    const entry = await generate(actor, await createPeriod(1, "second_half"), employee);
    await deduct(actor, entry, loan, 6000);
    await applyInterest(actor, loan, { base_type: "fixed_amount", amount: 2000, notes: "Entra en la primera cuota" });
    await applyInterest(actor, loan, { base_type: "fixed_amount", amount: 12000, notes: "Deja cuotas pendientes" });
    await generate(actor, await createPeriod(2, "first_half"), employee);
    const [first] = await applicationsOf(loan);

    const res = await cancelInterest(actor, loan, first.id);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/ya se empezó a cobrar/);
    expect((await first.reload()).status).toBe("active");
  });

  it("anular el último interés pendiente, con la cola anterior ya cobrada, completa el préstamo", async () => {
    const { employee, loan, actor, application } = await withInterest();
    await generate(actor, await createPeriod(2, "first_half"), employee);

    const res = await cancelInterest(actor, loan, application.id);

    expect(res.status).toBe(200);
    expect((await loan.reload()).status).toBe("completed");
  });

  it("pide motivo y no anula dos veces", async () => {
    const { loan, actor, application } = await withInterest();

    expect((await cancelInterest(actor, loan, application.id, " ")).status).toBe(400);
    await cancelInterest(actor, loan, application.id);
    expect((await cancelInterest(actor, loan, application.id)).status).toBe(400);
  });

  it("responde con loans_update o admin_granted, y 401 sin el permiso", async () => {
    const { loan, application } = await withInterest();

    expect((await cancelInterest(await createActor({ permissions: ["loans_write"] }), loan, application.id)).status).toBe(401);
    expect((await cancelInterest(await createActor({ permissions: ["loans_update"] }), loan, application.id)).status).toBe(200);

    const other = await createLoan(await createEmployee());
    await applyInterest(await admin(), other, { base_type: "fixed_amount", amount: 100, notes: "x" });
    const [otherApplication] = await applicationsOf(other);
    expect((await cancelInterest(await createActor({ role: "admin" }), other, otherApplication.id)).status).toBe(200);
  });
});

describe("POST /payroll-adjustments/loan-deduction con preview", () => {
  it("muestra el resultado sin pedir motivo y sin cambiar nada", async () => {
    const employee = await createEmployee();
    const loan = await createLoan(employee);
    const actor = await admin();
    const entry = await generate(actor, await createPeriod(1, "second_half"), employee);

    const res = await deduct(actor, entry, loan, 4000, { reason: "", preview: true });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ preview: true, amount_due: 10000, carried: 6000, deferred_balance: 6000 });
    expect(res.body.data.last_due).toEqual({ due_year: 2026, due_month: 3, due_period_type: "first_half" });
    expect((await rowsOf(loan)).map((i) => i.status)).toEqual(["deducted", "scheduled", "scheduled"]);
    expect(Number((await entry.reload()).loan_installments_deducted)).toBe(10000);
    await expect(db.LoanPayment.count({ where: { loan_id: loan.id } })).resolves.toBe(1);
  });
});

describe("GET /payroll/:payPeriodId con cuotas postergadas", () => {
  it("trae por cuota su estado y el saldo postergado del préstamo", async () => {
    const { actor, period } = await setup();

    const res = await as(actor).get(`/payroll/${period.id}`);

    expect(res.status).toBe(200);
    const [row] = res.body.data[0].loanInstallments;
    expect(row).toMatchObject({ status: "deferred", kind: "planned", adjustment_reason: "No llega" });
    expect(row.loan).toMatchObject({ num_installments: 3, deferred_balance: 10000 });
  });
});
