"use strict";
// Cambiar cuánto se descuenta de un préstamo de cuota fija en una liquidación (FLOWS.md §92):
// POST /payroll-adjustments/loan-deduction, y cómo conviven con generate, descartar, cerrar y la
// liquidación por baja. DOLAR_*_URL se setean antes de requerir la app (ver payroll.usdLoan.test.js).
process.env.DOLAR_HISTORY_API_URL = "https://history.test/dolares";
process.env.DOLAR_API_URL = "https://current.test/dolares";

const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { buildInstallmentRecords } = require("../../services/loanAmortizationService");

let seq = 0;
async function createEmployee(overrides = {}) {
  seq += 1;
  const n = 100000 + seq + Math.floor(Math.random() * 200000);
  return db.Employee.create({
    name: "Dora", lastname: "Ríos", dni: String(31000000 + n), cuil: String(20310000000 + n),
    hire_date: "2024-01-01", hourly_rate: 1000,
    ...overrides,
  });
}

// Préstamo con su plan real: entregado el 10/01/2026, la cuota 1 vence la 2ª quincena de enero.
async function createLoan(employee, { installments = 3, amount = installments * 10000, interest = 0, currency = "ARS" } = {}) {
  const loan = await db.Loan.create({
    employee_id: employee.id, plan_type: "fixed_installments", currency, amount,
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

const lastDayOfMonth = (year, month) => new Date(year, month, 0).getDate();
const createPeriod = (month, type, year = 2026) =>
  db.PayPeriod.create({
    start_date: `${year}-${String(month).padStart(2, "0")}-${type === "first_half" ? "01" : "16"}`,
    end_date: `${year}-${String(month).padStart(2, "0")}-${type === "first_half" ? "15" : String(lastDayOfMonth(year, month))}`,
    type, month, year,
  });

const payrollActor = () => createActor({ permissions: ["payroll_write", "payroll_delete", "pay_periods_update", "loans_write"] });
const editor = () => createActor({ permissions: ["payroll_adjustments_write"] });

async function generate(actor, period, employee) {
  const res = await as(actor).post(`/payroll/${period.id}/generate`);
  expect(res.status).toBe(201);
  return db.PayrollEntry.findOne({ where: { pay_period_id: period.id, employee_id: employee.id } });
}

const deduct = (actor, entry, loan, amount, reason = "Gastos médicos") =>
  as(actor).post("/payroll-adjustments/loan-deduction").send({ payroll_entry_id: entry.id, loan_id: loan.id, amount, reason });

const rowsOf = async (loan) =>
  (await db.LoanInstallment.findAll({ where: { loan_id: loan.id }, order: [["installment_number", "ASC"]] }));
const summaryOf = async (loan) =>
  (await rowsOf(loan)).map((i) => [i.installment_number, i.kind, i.status, Number(i.total_amount)]);
const dueOf = (row) => [row.due_year, row.due_month, row.due_period_type];
const paymentsOf = (loan) => db.LoanPayment.findAll({ where: { loan_id: loan.id }, order: [["loan_installment_id", "ASC"]] });
const balanceOf = async (loan) => Number((await loan.reload()).remaining_balance);

// Escenario base: préstamo de 3 cuotas de $10.000 y la liquidación de la 1ª cuota generada.
async function setup(loanOptions) {
  const employee = await createEmployee();
  const loan = await createLoan(employee, loanOptions);
  const period = await createPeriod(1, "second_half");
  const payroll = await payrollActor();
  const entry = await generate(payroll, period, employee);
  return { employee, loan, period, entry, payroll, actor: await editor() };
}

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

function mockUsdRate(venta, fecha) {
  global.fetch = jest.fn(async (url) =>
    String(url).startsWith("https://history.test")
      ? { ok: true, json: async () => ({ casa: "oficial", compra: venta - 50, venta, fecha }) }
      : { ok: false, status: 404 });
}

describe("POST /payroll-adjustments/loan-deduction", () => {
  it("pago parcial: descuenta lo indicado, anota el motivo y manda la diferencia al final del plan", async () => {
    const { loan, entry, actor } = await setup();
    const netBefore = Number(entry.net_amount);

    const res = await deduct(actor, entry, loan, 4000);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ amount_due: 10000, amount_paid: 4000, carried: 6000 });
    await entry.reload();
    expect(Number(entry.loan_installments_deducted)).toBe(4000);
    expect(Number(entry.net_amount)).toBe(netBefore + 6000);

    const [first] = await rowsOf(loan);
    expect(first.status).toBe("partial");
    expect(Number(first.paid_amount)).toBe(4000);
    expect(Number(first.carried_amount)).toBe(6000);
    expect(first.adjustment_reason).toBe("Gastos médicos");
    expect(first.adjusted_by).toBe(actor.user.id);
    expect(first.payroll_entry_id).toBe(entry.id);

    const payments = await paymentsOf(loan);
    expect(payments.map((p) => Number(p.amount))).toEqual([4000]);
    expect(payments[0].notes).toBe("Cuota 1/3 — pago parcial $4.000 de $10.000; $6.000 a saldos postergados");

    const queued = (await rowsOf(loan))[3];
    expect([queued.kind, queued.status, Number(queued.total_amount)]).toEqual(["carryover", "scheduled", 6000]);
    expect(dueOf(queued)).toEqual([2026, 3, "first_half"]);
    expect(await balanceOf(loan)).toBe(26000);

    const audit = await db.AuditLog.findOne({ where: { entity_type: "Loan", entity_id: loan.id, field_changed: "loan_deduction" } });
    expect(audit).not.toBeNull();
  });

  it("dos medias cuotas en dos quincenas quedan como una sola cuota al final", async () => {
    const { employee, loan, entry, payroll, actor } = await setup();
    await deduct(actor, entry, loan, 5000);
    const second = await generate(payroll, await createPeriod(2, "first_half"), employee);

    await deduct(actor, second, loan, 5000);

    expect(await summaryOf(loan)).toEqual([
      [1, "planned", "partial", 10000],
      [2, "planned", "partial", 10000],
      [3, "planned", "scheduled", 10000],
      [4, "carryover", "scheduled", 10000],
    ]);
  });

  it("postergar la cuota: no registra pago y el préstamo no baja", async () => {
    const { loan, entry, actor } = await setup();

    const res = await deduct(actor, entry, loan, 0);

    expect(res.status).toBe(200);
    expect((await rowsOf(loan))[0].status).toBe("deferred");
    expect(await paymentsOf(loan)).toEqual([]);
    expect(Number((await entry.reload()).loan_installments_deducted)).toBe(0);
    expect(await balanceOf(loan)).toBe(30000);
    expect((await summaryOf(loan))[3]).toEqual([4, "carryover", "scheduled", 10000]);
  });

  it("volver a la cuota completa deja todo como si nunca se hubiera tocado", async () => {
    const { loan, entry, actor } = await setup();
    const netBefore = Number(entry.net_amount);
    await deduct(actor, entry, loan, 0);

    const res = await deduct(actor, entry, loan, 10000, "");

    expect(res.status).toBe(200);
    const rows = await rowsOf(loan);
    expect(rows).toHaveLength(3);
    expect(rows[0].status).toBe("deducted");
    expect(rows[0].carried_amount).toBeNull();
    expect(rows[0].adjustment_reason).toBeNull();
    expect((await paymentsOf(loan)).map((p) => [Number(p.amount), p.notes])).toEqual([[10000, "Cuota 1/3"]]);
    expect(Number((await entry.reload()).net_amount)).toBe(netBefore);
    expect(await balanceOf(loan)).toBe(20000);
  });

  it("imputa primero el interés: el capital pendiente baja solo por el resto", async () => {
    const { loan, entry, actor } = await setup({ installments: 3, amount: 30000, interest: 10 });
    const [first] = await rowsOf(loan);
    const interest = Number(first.interest_amount);

    await deduct(actor, entry, loan, 5000);

    const [updated] = await rowsOf(loan);
    expect(Number(updated.paid_interest_amount)).toBe(interest);
    expect(Number(updated.paid_principal_amount)).toBe(5000 - interest);
    expect(await balanceOf(loan)).toBe(30000 - (5000 - interest));
  });

  it("con cuotas atrasadas imputa el importe de la más vieja a la más nueva", async () => {
    const employee = await createEmployee();
    const loan = await createLoan(employee);
    const entry = await generate(await payrollActor(), await createPeriod(2, "first_half"), employee);

    const res = await deduct(await editor(), entry, loan, 13000);

    expect(res.body.data).toMatchObject({ amount_due: 20000, amount_paid: 13000, carried: 7000 });
    const rows = await rowsOf(loan);
    expect(rows.slice(0, 2).map((i) => [i.status, Number(i.paid_amount)])).toEqual([["deducted", 10000], ["partial", 3000]]);
    expect(Number((await entry.reload()).loan_installments_deducted)).toBe(13000);
  });

  it("al postergar una cuota atrasada, regenerar no la vuelve a cobrar desde la cola", async () => {
    const employee = await createEmployee();
    const loan = await createLoan(employee, { installments: 1 });
    const period = await createPeriod(4, "first_half");
    const payroll = await payrollActor();
    const entry = await generate(payroll, period, employee);
    await deduct(await editor(), entry, loan, 0);

    await generate(payroll, period, employee);

    expect(Number((await entry.reload()).loan_installments_deducted)).toBe(0);
    const queued = (await rowsOf(loan))[1];
    expect(queued.status).toBe("scheduled");
    expect(dueOf(queued)).toEqual([2026, 4, "second_half"]);
  });

  it("regenerar la liquidación respeta el importe que se había cargado", async () => {
    const { loan, period, entry, payroll, actor } = await setup();
    await deduct(actor, entry, loan, 4000);

    await generate(payroll, period, (await entry.getEmployee()));

    await entry.reload();
    expect(Number(entry.loan_installments_deducted)).toBe(4000);
    expect((await paymentsOf(loan)).map((p) => Number(p.amount))).toEqual([4000]);
    expect(await balanceOf(loan)).toBe(26000);
    expect(await rowsOf(loan)).toHaveLength(4);
  });

  it("descartar el borrador revierte el pago parcial y borra la cola", async () => {
    const { loan, entry, payroll, actor } = await setup();
    await deduct(actor, entry, loan, 4000);

    const res = await as(payroll).delete(`/payroll/${entry.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.reverted_installments).toBe(1);
    expect(await summaryOf(loan)).toEqual([
      [1, "planned", "scheduled", 10000],
      [2, "planned", "scheduled", 10000],
      [3, "planned", "scheduled", 10000],
    ]);
    expect((await rowsOf(loan))[0].adjustment_reason).toBeNull();
    expect(await paymentsOf(loan)).toEqual([]);
    expect(await balanceOf(loan)).toBe(30000);
  });

  it("no se completa mientras queden saldos postergados, y sí al cobrar la cola", async () => {
    const { employee, loan, entry, payroll, actor } = await setup({ installments: 1 });
    await deduct(actor, entry, loan, 0);
    expect((await loan.reload()).status).toBe("active");

    const next = await generate(payroll, await createPeriod(2, "first_half"), employee);

    expect(Number(next.loan_installments_deducted)).toBe(10000);
    expect((await paymentsOf(loan)).map((p) => p.notes)).toEqual(["Saldo postergado (cuota 2)"]);
    expect((await loan.reload()).status).toBe("completed");
    expect(await balanceOf(loan)).toBe(0);
  });

  it("en la última cuota: postergar reactiva el préstamo que generate había completado", async () => {
    const { loan, entry, actor } = await setup({ installments: 1 });
    expect((await loan.reload()).status).toBe("completed");

    const res = await deduct(actor, entry, loan, 2500);

    expect(res.status).toBe(200);
    expect(res.body.data.loan.status).toBe("active");
    expect(await balanceOf(loan)).toBe(7500);
  });

  it("pago parcial sobre una cuota de la cola: el resto vuelve al final", async () => {
    const { employee, loan, entry, payroll, actor } = await setup({ installments: 1 });
    await deduct(actor, entry, loan, 0);
    const next = await generate(payroll, await createPeriod(2, "first_half"), employee);

    await deduct(actor, next, loan, 6000);

    expect(await summaryOf(loan)).toEqual([
      [1, "planned", "deferred", 10000],
      [2, "carryover", "partial", 10000],
      [3, "carryover", "scheduled", 4000],
    ]);
    expect(dueOf((await rowsOf(loan))[2])).toEqual([2026, 2, "second_half"]);
    expect(await balanceOf(loan)).toBe(4000);
  });

  it("no deja deshacer una postergación cuyo saldo ya se cobró en una liquidación posterior", async () => {
    const { employee, loan, entry, payroll, actor } = await setup({ installments: 1 });
    await deduct(actor, entry, loan, 0);
    await generate(payroll, await createPeriod(2, "first_half"), employee);

    const undo = await deduct(actor, entry, loan, 10000);
    const discard = await as(payroll).delete(`/payroll/${entry.id}`);

    expect(undo.status).toBe(400);
    expect(discard.status).toBe(400);
    expect(undo.body.message).toMatch(/ya se cobró en una liquidación posterior/);
    expect(discard.body.error).toMatch(/ya se cobró en una liquidación posterior/);
    expect(await summaryOf(loan)).toEqual([[1, "planned", "deferred", 10000], [2, "carryover", "deducted", 10000]]);
    expect((await paymentsOf(loan)).map((p) => Number(p.amount))).toEqual([10000]);
  });

  it("préstamo en dólares: el parcial se guarda en USD y al cerrar la quincena se recalcula sobre lo pagado", async () => {
    mockUsdRate(1500, "2026-02-01");
    const { loan, period, entry, payroll, actor } = await setup({ installments: 3, amount: 300, currency: "USD" });

    const res = await deduct(actor, entry, loan, 40);

    expect(res.status).toBe(200);
    expect(Number((await entry.reload()).loan_installments_deducted)).toBe(60000);
    const [payment] = await paymentsOf(loan);
    expect([Number(payment.amount), Number(payment.exchange_rate), Number(payment.amount_ars)]).toEqual([40, 1500, 60000]);
    expect(payment.notes).toBe("Cuota 1/3 — pago parcial USD 40 de USD 100; USD 60 a saldos postergados (Cot: $1500)");

    const closed = await as(payroll).put(`/pay-periods/${period.id}/close`).send({ usd_exchange_rate: 1600 });

    expect(closed.status).toBe(200);
    await payment.reload();
    expect(Number(payment.amount_ars)).toBe(64000);
    expect(payment.notes).toBe("Cuota 1/3 — pago parcial USD 40 de USD 100; USD 60 a saldos postergados (Cot: $1600)");
    expect(Number((await entry.reload()).loan_installments_deducted)).toBe(64000);
  });

  it("la liquidación por baja cobra completa la cola y deja registrado lo pagado", async () => {
    const { loan, entry, payroll, actor } = await setup();
    await deduct(actor, entry, loan, 0);

    const res = await as(payroll).post(`/loans/${loan.id}/settle`).send({ reason: "resignation" });

    expect(res.status).toBe(200);
    const rows = await rowsOf(loan);
    expect(rows.slice(1).map((i) => [i.kind, i.status, Number(i.paid_amount)])).toEqual([
      ["planned", "prepaid", 10000],
      ["planned", "prepaid", 10000],
      ["carryover", "prepaid", 10000],
    ]);
    expect(await balanceOf(loan)).toBe(0);
    expect((await loan.reload()).status).toBe("completed");
  });

  it.each([
    ["un importe mayor que lo que vence", { amount: 10000.5 }, /entre 0 y \$10\.000/],
    ["un importe negativo", { amount: -1 }, /cero o mayor/],
    ["un importe vacío", { amount: "" }, /cero o mayor/],
    ["menos que la cuota sin motivo", { amount: 5000, reason: "  " }, /motivo/],
  ])("rechaza %s sin cambiar nada", async (_label, { amount, reason }, message) => {
    const { loan, entry, actor } = await setup();

    const res = await deduct(actor, entry, loan, amount, reason);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(await summaryOf(loan)).toHaveLength(3);
    expect((await rowsOf(loan))[0].status).toBe("deducted");
    expect((await paymentsOf(loan)).map((p) => Number(p.amount))).toEqual([10000]);
    expect(await balanceOf(loan)).toBe(20000);
  });

  it("rechaza un préstamo de otro empleado o de los viejos a discreción", async () => {
    const { employee, entry, actor } = await setup();
    const foreign = await createLoan(await createEmployee());
    const discretionary = await db.Loan.create({
      employee_id: employee.id, plan_type: "discretionary", amount: 1000, remaining_balance: 1000,
      start_date: "2026-01-10", status: "active",
    });

    expect((await deduct(actor, entry, foreign, 0)).body.message).toMatch(/no es del empleado/);
    expect((await deduct(actor, entry, discretionary, 0)).body.message).toMatch(/cuota fija/);
  });

  it("rechaza un préstamo sin cuotas para esta liquidación", async () => {
    const { employee, entry, actor } = await setup();
    const later = await createLoan(employee);
    await db.LoanInstallment.update({ due_year: 2027 }, { where: { loan_id: later.id } });

    const res = await deduct(actor, entry, later, 0);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/ninguna cuota/);
  });

  it("permite el cambio con la liquidación confirmada", async () => {
    const { loan, entry, actor } = await setup();
    await entry.update({ status: "confirmed" });

    expect((await deduct(actor, entry, loan, 0)).status).toBe(200);
  });

  it("bloquea una liquidación pagada y una quincena cerrada", async () => {
    const { loan, period, entry, actor } = await setup();

    await entry.update({ status: "paid" });
    const paid = await deduct(actor, entry, loan, 0);
    await entry.update({ status: "confirmed" });
    await period.update({ status: "closed" });
    const closed = await deduct(actor, entry, loan, 0);

    expect(paid.status).toBe(400);
    expect(paid.body.message).toMatch(/ya pagada/);
    expect(closed.status).toBe(400);
    expect(closed.body.message).toMatch(/cerrada/);
    expect((await rowsOf(loan))[0].status).toBe("deducted");
  });

  describe("permisos", () => {
    it("alcanza con payroll_adjustments_write", async () => {
      const { loan, entry } = await setup();

      expect((await deduct(await editor(), entry, loan, 0)).status).toBe(200);
    });

    it("sin el permiso responde 401 y no cambia nada", async () => {
      const { loan, entry } = await setup();
      const outsider = await createActor({ permissions: ["payroll_adjustments_read", "payroll_write", "loans_write"] });

      expect((await deduct(outsider, entry, loan, 0)).status).toBe(401);
      expect((await rowsOf(loan))[0].status).toBe("deducted");
    });

    it("con admin_granted también puede", async () => {
      const { loan, entry } = await setup();

      expect((await deduct(await createActor({ role: "admin" }), entry, loan, 0)).status).toBe(200);
    });
  });
});
