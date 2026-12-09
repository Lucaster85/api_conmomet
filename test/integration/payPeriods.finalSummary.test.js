"use strict";
// Resumen de las liquidaciones finales en GET /pay-periods: alimenta el botón "Liquidaciones finales"
// de Quincenas y su punto rojo (hay algo por revisar).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let seq = 0;
async function createEmployee() {
  seq += 1;
  const n = Math.floor(Math.random() * 900000) + seq;
  return db.Employee.create({
    name: "Juan", lastname: "Pérez", dni: String(30000000 + n), cuil: String(20300000000 + n),
    hire_date: "2020-03-01", hourly_rate: 0, pay_type: "monthly", monthly_salary: 900000,
  });
}

const finalPeriod = (month) => db.PayPeriod.create({
  type: "final", year: 2026, month,
  start_date: `2026-${String(month).padStart(2, "0")}-01`, end_date: `2026-${String(month).padStart(2, "0")}-28`,
});

async function entry(period, status) {
  const employee = await createEmployee();
  return db.PayrollEntry.create({ employee_id: employee.id, pay_period_id: period.id, status, gross_amount: 1000, net_amount: 1000 });
}

async function termination(date, extra = {}) {
  const employee = await createEmployee();
  return db.EmployeeTermination.create({
    employee_id: employee.id, type: "resignation", termination_date: date, notice_given: "none", status: "confirmed", ...extra,
  });
}

async function listPeriods() {
  const actor = await createActor({ role: "admin" });
  const res = await as(actor).get("/pay-periods");
  expect(res.status).toBe(200);
  return res.body.data;
}

describe("GET /pay-periods — resumen de liquidaciones finales", () => {
  it("cuenta las liquidaciones de cada período final por estado", async () => {
    const october = await finalPeriod(10);
    const november = await finalPeriod(11);
    for (const status of ["draft", "draft", "confirmed", "paid"]) await entry(october, status);
    await entry(november, "draft");

    const data = await listPeriods();

    expect(data.find((p) => p.id === october.id).final_summary).toEqual({ draft: 2, confirmed: 1, paid: 1, pending_generation: 0, to_review: 3 });
    expect(data.find((p) => p.id === november.id).final_summary).toEqual({ draft: 1, confirmed: 0, paid: 0, pending_generation: 0, to_review: 1 });
  });

  it("suma como pendiente el egreso confirmado sin liquidación generada, en el mes del egreso", async () => {
    const october = await finalPeriod(10);
    const november = await finalPeriod(11);
    await termination("2026-10-31");
    await termination("2026-10-15", { status: "draft" });
    await termination("2026-10-15", { status: "cancelled" });

    const data = await listPeriods();

    expect(data.find((p) => p.id === october.id).final_summary).toMatchObject({ pending_generation: 1, to_review: 1 });
    expect(data.find((p) => p.id === november.id).final_summary).toMatchObject({ pending_generation: 0, to_review: 0 });
  });

  it("no deja nada por revisar cuando todo el período final está pagado", async () => {
    const october = await finalPeriod(10);
    const paid = await entry(october, "paid");
    await termination("2026-10-20", { final_payroll_entry_id: paid.id });

    const data = await listPeriods();

    expect(data.find((p) => p.id === october.id).final_summary).toEqual({ draft: 0, confirmed: 0, paid: 1, pending_generation: 0, to_review: 0 });
  });

  it("no agrega el resumen a las quincenas", async () => {
    const period = await db.PayPeriod.create({ type: "first_half", year: 2026, month: 10, start_date: "2026-10-01", end_date: "2026-10-15" });

    const data = await listPeriods();

    expect(data.find((p) => p.id === period.id)).not.toHaveProperty("final_summary");
  });
});
