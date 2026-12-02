"use strict";
// `generate` excluye a los empleados con un egreso vigente cuyo último día ya entró en el
// período (PLAN_BAJA_QUINCENA_V2.md §1.3/D3): no se les genera un borrador nuevo, y si ya tenían
// uno obsoleto de una corrida anterior lo elimina revirtiendo lo que había imputado.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let seq = 0;
async function createEmployee(overrides = {}) {
  seq += 1;
  const n = 800000 + seq + Math.floor(Math.random() * 90000);
  return db.Employee.create({
    name: "Marcos", lastname: "Díaz", dni: String(30000000 + n), cuil: String(20300000000 + n),
    hire_date: "2024-01-01", hourly_rate: 1000,
    ...overrides,
  });
}

const createPeriod = (overrides = {}) =>
  db.PayPeriod.create({
    start_date: "2026-10-01", end_date: "2026-10-15", type: "first_half", month: 10, year: 2026,
    ...overrides,
  });

const createTermination = (employee, overrides = {}) =>
  db.EmployeeTermination.create({
    employee_id: employee.id, type: "resignation", termination_date: "2026-10-10", status: "draft",
    ...overrides,
  });

const generate = (period) => {
  const actor = createActor({ permissions: ["payroll_write"] });
  return actor.then((a) => as(a).post(`/payroll/${period.id}/generate`));
};

describe("POST /payroll/:payPeriodId/generate — egresos en curso", () => {
  it("no genera al empleado con egreso draft cuyo último día cae en el período, y lo informa en skipped", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    await createTermination(employee);

    const res = await generate(period);

    expect(res.status).toBe(201);
    expect(res.body.data.find((e) => e.employee_id === employee.id)).toBeUndefined();
    expect(res.body.skipped).toEqual([
      expect.objectContaining({ employee_id: employee.id, removed_draft: false, termination_status: "draft" }),
    ]);
    await expect(db.PayrollEntry.findOne({ where: { employee_id: employee.id, pay_period_id: period.id } })).resolves.toBeNull();
  });

  it("elimina el borrador obsoleto del empleado egresado y lo revierte", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const entry = await db.PayrollEntry.create({ employee_id: employee.id, pay_period_id: period.id, status: "draft" });
    await createTermination(employee);

    const res = await generate(period);

    expect(res.status).toBe(201);
    const skippedRow = res.body.skipped.find((s) => s.employee_id === employee.id);
    expect(skippedRow.removed_draft).toBe(true);
    await expect(db.PayrollEntry.findByPk(entry.id)).resolves.toBeNull();
  });

  it("no excluye a quien tiene la baja programada para después del fin del período", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    await createTermination(employee, { termination_date: "2026-10-20" });

    const res = await generate(period);

    expect(res.status).toBe(201);
    expect(res.body.skipped).toEqual([]);
    expect(res.body.data.some((e) => e.employee_id === employee.id)).toBe(true);
  });

  it("no toca una entry ya confirmada del empleado egresado", async () => {
    const employee = await createEmployee();
    const period = await createPeriod();
    const entry = await db.PayrollEntry.create({ employee_id: employee.id, pay_period_id: period.id, status: "confirmed" });
    await createTermination(employee);

    const res = await generate(period);

    expect(res.status).toBe(201);
    const skippedRow = res.body.skipped.find((s) => s.employee_id === employee.id);
    expect(skippedRow.removed_draft).toBe(false);
    await entry.reload();
    expect(entry.status).toBe("confirmed");
  });
});
