"use strict";
// DELETE /payroll/:id — botón "Eliminar borrador" de Quincenas (PLAN_BAJA_QUINCENA_V2.md §1.4).
// Pasa por el mismo discardDraftEntry que absorbe el borrador al confirmar un egreso (§1.1):
// revierte cuotas de préstamo, adelantos vinculados, y respeta D1 (funciona con la quincena
// cerrada, se rechaza solo con la pagada).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let seq = 0;
async function createEmployee(overrides = {}) {
  seq += 1;
  const n = 900000 + seq + Math.floor(Math.random() * 90000);
  return db.Employee.create({
    name: "Lucía", lastname: "Fernández", dni: String(30000000 + n), cuil: String(20300000000 + n),
    hire_date: "2024-01-01", hourly_rate: 1000,
    ...overrides,
  });
}

const createPeriod = (overrides = {}) =>
  db.PayPeriod.create({
    start_date: "2026-10-01", end_date: "2026-10-15", type: "first_half", month: 10, year: 2026,
    ...overrides,
  });

const createEntry = (employee, period, overrides = {}) =>
  db.PayrollEntry.create({ employee_id: employee.id, pay_period_id: period.id, status: "draft", ...overrides });

async function createLoan(employee, overrides = {}) {
  return db.Loan.create({
    employee_id: employee.id, plan_type: "fixed_installments", currency: "ARS", amount: 100000,
    num_installments: 4, monthly_interest_percent: 0, installment_frequency: "biweekly",
    remaining_balance: 70000, start_date: "2026-01-10", status: "active",
    ...overrides,
  });
}

const createDeductedInstallment = (loan, entry, overrides = {}) =>
  db.LoanInstallment.create({
    loan_id: loan.id, installment_number: 3, due_year: 2026, due_month: 10, due_period_type: "first_half",
    principal_amount: 10000, interest_amount: 500, total_amount: 10500, remaining_principal_after: 60000,
    status: "deducted", payroll_entry_id: entry.id, deducted_at: "2026-10-15",
    ...overrides,
  });

const deleteDraft = (actor, entryId) => as(actor).delete(`/payroll/${entryId}`);

describe("DELETE /payroll/:id", () => {
  it("elimina el borrador, revierte la cuota de préstamo y desvincula el adelanto", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const entry = await createEntry(employee, period, { gross_amount: 50000, net_amount: 40000 });
    const loan = await createLoan(employee);
    const installment = await createDeductedInstallment(loan, entry);
    const advance = await db.SalaryAdvance.create({
      employee_id: employee.id, pay_period_id: period.id, amount: 5000, date: "2026-10-05",
      payment_method: "efectivo", status: "approved", paid_at: new Date(),
    });
    const actor = await createActor({ permissions: ["payroll_write"] });

    const res = await deleteDraft(actor, entry.id);

    expect(res.status).toBe(200);
    await expect(db.PayrollEntry.findByPk(entry.id)).resolves.toBeNull();
    await installment.reload();
    expect(installment.status).toBe("scheduled");
    expect(installment.payroll_entry_id).toBeNull();
    await loan.reload();
    expect(Number(loan.remaining_balance)).toBe(80000);
    await advance.reload();
    expect(advance.pay_period_id).toBeNull();
  });

  it("una entry con dos cuotas del mismo préstamo restituye los dos capitales", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const entry = await createEntry(employee, period);
    const loan = await createLoan(employee, { remaining_balance: 50000 });
    const inst1 = await createDeductedInstallment(loan, entry, { installment_number: 2, principal_amount: 10000, remaining_principal_after: 60000 });
    const inst2 = await createDeductedInstallment(loan, entry, { installment_number: 3, principal_amount: 10000, remaining_principal_after: 50000 });
    const actor = await createActor({ permissions: ["payroll_write"] });

    const res = await deleteDraft(actor, entry.id);

    expect(res.status).toBe(200);
    await loan.reload();
    expect(Number(loan.remaining_balance)).toBe(70000);
    await inst1.reload();
    await inst2.reload();
    expect(inst1.status).toBe("scheduled");
    expect(inst2.status).toBe("scheduled");
  });

  it("el préstamo que había quedado completed vuelve a active si el saldo restituido es positivo", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const entry = await createEntry(employee, period);
    const loan = await createLoan(employee, { remaining_balance: 0, status: "completed" });
    await createDeductedInstallment(loan, entry, { installment_number: 4, principal_amount: 10000, remaining_principal_after: 0 });
    const actor = await createActor({ permissions: ["payroll_write"] });

    const res = await deleteDraft(actor, entry.id);

    expect(res.status).toBe(200);
    await loan.reload();
    expect(loan.status).toBe("active");
    expect(Number(loan.remaining_balance)).toBe(10000);
  });

  it("no toca un préstamo cancelled", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const entry = await createEntry(employee, period);
    const loan = await createLoan(employee, { remaining_balance: 10000, status: "cancelled" });
    await createDeductedInstallment(loan, entry, { installment_number: 4, principal_amount: 10000, remaining_principal_after: 0 });
    const actor = await createActor({ permissions: ["payroll_write"] });

    const res = await deleteDraft(actor, entry.id);

    expect(res.status).toBe(200);
    await loan.reload();
    expect(loan.status).toBe("cancelled");
    expect(Number(loan.remaining_balance)).toBe(10000);
  });

  it("funciona con la quincena cerrada", async () => {
    const employee = await createEmployee();
    const period = await createPeriod({ status: "closed" });
    const entry = await createEntry(employee, period);
    const actor = await createActor({ permissions: ["payroll_write"] });

    const res = await deleteDraft(actor, entry.id);

    expect(res.status).toBe(200);
    await expect(db.PayrollEntry.findByPk(entry.id)).resolves.toBeNull();
  });

  it("responde 400 con la quincena pagada", async () => {
    const employee = await createEmployee();
    const period = await createPeriod({ status: "paid" });
    const entry = await createEntry(employee, period);
    const actor = await createActor({ permissions: ["payroll_write"] });

    const res = await deleteDraft(actor, entry.id);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/quincena ya pagada/);
    await expect(db.PayrollEntry.findByPk(entry.id)).resolves.not.toBeNull();
  });

  it("responde 400 con una entry confirmada o pagada", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const confirmed = await createEntry(employee, period, { status: "confirmed" });
    const actor = await createActor({ permissions: ["payroll_write"] });

    const res = await deleteDraft(actor, confirmed.id);

    expect(res.status).toBe(400);
    await expect(db.PayrollEntry.findByPk(confirmed.id)).resolves.not.toBeNull();
  });

  it("sin payroll_write responde 401; con admin_granted elimina", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const entry = await createEntry(employee, period);
    const sinPermiso = await createActor({ permissions: [] });
    expect((await deleteDraft(sinPermiso, entry.id)).status).toBe(401);

    const admin = await createActor({ role: "admin" });
    expect((await deleteDraft(admin, entry.id)).status).toBe(200);
  });
});

describe("DELETE /payroll/:id con pagos manuales de préstamos a discreción", () => {
  const createDiscretionaryLoan = (employee, overrides = {}) =>
    db.Loan.create({
      employee_id: employee.id, plan_type: "discretionary", currency: "ARS", amount: 100000,
      remaining_balance: 30000, start_date: "2026-01-10", status: "active",
      ...overrides,
    });

  // El pago se registra por el endpoint real, que es el que baja el saldo (modal de la liquidación).
  async function payFromPayroll(loan, entry, amount, extra = {}) {
    const actor = await createActor({ permissions: ["loan_payments_write"] });
    const res = await as(actor).post("/loan-payments")
      .send({ loan_id: loan.id, payroll_entry_id: entry.id, amount, date: "2026-10-15", ...extra });
    expect(res.status).toBe(201);
  }

  async function setup() {
    const employee = await createEmployee();
    const entry = await createEntry(employee, await createPeriod(), { gross_amount: 80000, net_amount: 80000 });
    return { employee, entry, actor: await createActor({ permissions: ["payroll_write"] }) };
  }

  const balanceOf = async (loan) => Number((await loan.reload()).remaining_balance);

  it("devuelve al préstamo lo que se había descontado a mano", async () => {
    const { employee, entry, actor } = await setup();
    const loan = await createDiscretionaryLoan(employee);
    await payFromPayroll(loan, entry, 12000);
    expect(await balanceOf(loan)).toBe(18000);

    const res = await deleteDraft(actor, entry.id);

    expect(res.status).toBe(200);
    expect(await balanceOf(loan)).toBe(30000);
    await expect(db.LoanPayment.count({ where: { loan_id: loan.id } })).resolves.toBe(0);
  });

  it("reactiva un préstamo que el pago descartado había dado por terminado", async () => {
    const { employee, entry, actor } = await setup();
    const loan = await createDiscretionaryLoan(employee);
    await payFromPayroll(loan, entry, 30000);
    expect((await loan.reload()).status).toBe("completed");

    await deleteDraft(actor, entry.id);

    expect(await balanceOf(loan)).toBe(30000);
    expect(loan.status).toBe("active");
  });

  it("suma varios pagos del mismo préstamo y devuelve los de uno en dólares en dólares", async () => {
    const { employee, entry, actor } = await setup();
    const pesos = await createDiscretionaryLoan(employee);
    const dollars = await createDiscretionaryLoan(employee, { currency: "USD", amount: 500, remaining_balance: 300 });
    await payFromPayroll(pesos, entry, 5000);
    await payFromPayroll(pesos, entry, 7000);
    await payFromPayroll(dollars, entry, 100, { exchange_rate: 1500 });

    await deleteDraft(actor, entry.id);

    expect(await balanceOf(pesos)).toBe(30000);
    expect(await balanceOf(dollars)).toBe(300);
  });

  it("no toca los pagos manuales cargados en otra liquidación", async () => {
    const { employee, entry, actor } = await setup();
    const loan = await createDiscretionaryLoan(employee);
    const other = await createEntry(employee, await createPeriod({ start_date: "2026-09-16", end_date: "2026-09-30", type: "second_half", month: 9 }), { gross_amount: 80000, net_amount: 80000 });
    await payFromPayroll(loan, other, 4000);
    await payFromPayroll(loan, entry, 6000);

    await deleteDraft(actor, entry.id);

    expect(await balanceOf(loan)).toBe(26000);
    await expect(db.LoanPayment.count({ where: { loan_id: loan.id } })).resolves.toBe(1);
  });
});
