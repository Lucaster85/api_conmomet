"use strict";
// Portal del empleado con cuotas flexibles (FLOWS.md §92): su plan de cuotas y la línea de préstamo
// del recibo, sin los datos internos del cambio.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

// Un empleado con usuario de portal, un préstamo con la primera cuota postergada y un interés.
async function setup() {
  const actor = await createActor();
  const employee = await db.Employee.create({
    name: "Nora", lastname: "Luz", dni: "34111222", cuil: "20341112220", hire_date: "2024-01-01",
    hourly_rate: 1000, user_id: actor.user.id,
  });
  const period = await db.PayPeriod.create({
    start_date: "2026-01-16", end_date: "2026-01-31", type: "second_half", month: 1, year: 2026,
  });
  const entry = await db.PayrollEntry.create({
    employee_id: employee.id, pay_period_id: period.id, status: "confirmed", gross_amount: 50000, net_amount: 50000,
  });
  const loan = await db.Loan.create({
    employee_id: employee.id, plan_type: "fixed_installments", currency: "ARS", amount: 10000, num_installments: 1,
    installment_amount: 10000, installment_frequency: "biweekly", remaining_balance: 10000, start_date: "2026-01-10", status: "active",
  });
  const base = { loan_id: loan.id, due_year: 2026, principal_amount: 10000, total_amount: 10000, remaining_principal_after: 0 };
  await db.LoanInstallment.create({
    ...base, installment_number: 1, due_month: 1, due_period_type: "second_half", status: "deferred",
    payroll_entry_id: entry.id, paid_amount: 0, carried_amount: 10000, adjustment_reason: "Dato interno",
    adjusted_by: actor.user.id, adjusted_at: new Date(),
  });
  await db.LoanInstallment.create({ ...base, installment_number: 2, kind: "carryover", due_month: 2, due_period_type: "first_half" });
  const interest = { loan_id: loan.id, applied_by: actor.user.id, applied_at: "2026-02-01", capital_before: 10000, capital_after: 10500, interest_amount: 500, base_type: "fixed_amount" };
  await db.LoanInterestApplication.create({ ...interest, notes: "Nota interna" });
  await db.LoanInterestApplication.create({ ...interest, status: "cancelled", notes: "Anulado" });
  return { actor };
}

describe("portal del empleado: préstamos", () => {
  it("trae su plan de cuotas y los intereses vigentes, sin motivos ni nombres internos", async () => {
    const { actor } = await setup();

    const res = await as(actor).get("/me/loans");

    expect(res.status).toBe(200);
    const [loan] = res.body.data;
    expect(loan.installments.map((i) => [i.installment_number, i.kind, i.status])).toEqual([[1, "planned", "deferred"], [2, "carryover", "scheduled"]]);
    expect(loan.interestApplications.map((a) => Number(a.interest_amount))).toEqual([500]);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toMatch(/Dato interno|Nota interna|adjusted_by|applied_by/);
  });

  it("el recibo trae la línea de préstamo aunque no se haya descontado nada", async () => {
    const { actor } = await setup();

    const res = await as(actor).get("/me/payroll");

    expect(res.status).toBe(200);
    const [line] = res.body.data[0].loanInstallments;
    expect(line).toMatchObject({ status: "deferred" });
    expect(line.loan).toMatchObject({ num_installments: 1, currency: "ARS" });
    expect(line.adjustment_reason).toBeUndefined();
  });
});

describe("estado de la liquidación de cada cuota", () => {
  const statusesOf = (installments) => installments.map((i) => i.payrollEntry?.status ?? null);

  it("el detalle del préstamo dice en qué liquidación está cada cuota y su pago", async () => {
    await setup();
    const loan = await db.Loan.findOne();
    const entry = await db.PayrollEntry.findOne();
    await db.LoanPayment.create({ loan_id: loan.id, payroll_entry_id: entry.id, amount: 100, date: "2026-01-31" });
    const admin = await createActor({ permissions: ["loans_read"] });

    const before = await as(admin).get(`/loans/${loan.id}`);
    await entry.update({ status: "paid" });
    const after = await as(admin).get(`/loans/${loan.id}`);

    expect(before.status).toBe(200);
    expect(statusesOf(before.body.installments)).toEqual(["confirmed", null]);
    expect(before.body.installments[0].payrollEntry.payPeriod).toMatchObject({ type: "second_half", month: 1, year: 2026 });
    expect(before.body.payments[0].payrollEntry.status).toBe("confirmed");
    expect(statusesOf(after.body.installments)).toEqual(["paid", null]);
  });

  it("el portal recibe solo el estado de la liquidación de cada cuota", async () => {
    const { actor } = await setup();

    const res = await as(actor).get("/me/loans");

    const [{ installments }] = res.body.data;
    expect(statusesOf(installments)).toEqual(["confirmed", null]);
    expect(Object.keys(installments[0].payrollEntry).sort()).toEqual(["id", "status"]);
  });
});
