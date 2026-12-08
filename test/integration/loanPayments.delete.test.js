"use strict";
// DELETE /loan-payments/:id — solo para pagos cargados a mano; el de una cuota no se borra suelto.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let seq = 0;
async function createLoan(overrides = {}) {
  seq += 1;
  const n = 400000 + seq + Math.floor(Math.random() * 90000);
  const employee = await db.Employee.create({
    name: "Mara", lastname: "Sosa", dni: String(32000000 + n), cuil: String(20320000000 + n),
    hire_date: "2024-01-01", hourly_rate: 1000,
  });
  return db.Loan.create({
    employee_id: employee.id, plan_type: "discretionary", currency: "ARS", amount: 100000,
    remaining_balance: 70000, start_date: "2026-01-10", status: "active",
    ...overrides,
  });
}

const createPayment = (loan, overrides = {}) =>
  db.LoanPayment.create({ loan_id: loan.id, amount: 10500, date: "2026-10-15", ...overrides });

const deletePayment = async (payment, permissions = ["loan_payments_delete"]) =>
  as(await createActor({ permissions })).delete(`/loan-payments/${payment.id}`);

describe("DELETE /loan-payments/:id", () => {
  it("rechaza el pago de una cuota sin cambiar la cuota, el saldo ni el pago", async () => {
    const loan = await createLoan({ plan_type: "fixed_installments", num_installments: 4 });
    const installment = await db.LoanInstallment.create({
      loan_id: loan.id, installment_number: 3, due_year: 2026, due_month: 10, due_period_type: "first_half",
      principal_amount: 10000, interest_amount: 500, total_amount: 10500, remaining_principal_after: 60000,
      status: "deducted",
    });
    const payment = await createPayment(loan, { loan_installment_id: installment.id });
    await installment.update({ loan_payment_id: payment.id });

    const res = await deletePayment(payment);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/pago de una cuota/);
    expect(Number((await loan.reload()).remaining_balance)).toBe(70000);
    expect((await installment.reload()).loan_payment_id).toBe(payment.id);
    await expect(db.LoanPayment.findByPk(payment.id)).resolves.not.toBeNull();
  });

  it("borra un pago cargado a mano y devuelve su importe al saldo", async () => {
    const loan = await createLoan();
    const payment = await createPayment(loan);

    const res = await deletePayment(payment);

    expect(res.status).toBe(204);
    expect(Number((await loan.reload()).remaining_balance)).toBe(80500);
    await expect(db.LoanPayment.findByPk(payment.id)).resolves.toBeNull();
  });

  it("sin loan_payments_delete responde 401", async () => {
    const payment = await createPayment(await createLoan());

    expect((await deletePayment(payment, ["loan_payments_write"])).status).toBe(401);
  });
});
