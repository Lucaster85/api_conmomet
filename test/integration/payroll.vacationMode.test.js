"use strict";
// Modo de liquidación de vacaciones de los sueldos fijos (FIXED_SALARY_VACATION_MODE).
// Junio 2026 arranca un lunes: del 8 al 14 y del 22 al 28 son semanas de lunes a domingo
// (7 días corridos, 5 hábiles).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

const original = process.env.FIXED_SALARY_VACATION_MODE;
beforeEach(() => { delete process.env.FIXED_SALARY_VACATION_MODE; });
afterAll(() => {
  if (original === undefined) delete process.env.FIXED_SALARY_VACATION_MODE;
  else process.env.FIXED_SALARY_VACATION_MODE = original;
});

let seq = 0;
async function createEmployee(extra = {}) {
  seq += 1;
  const n = Math.floor(Math.random() * 900000) + seq;
  return db.Employee.create({
    name: "Juan", lastname: `Pérez${seq}`, dni: String(30000000 + n), cuil: String(20300000000 + n),
    hire_date: "2020-01-01", hourly_rate: 1000, status: "active", ...extra,
  });
}

const secondHalf = () => db.PayPeriod.create({ type: "second_half", year: 2026, month: 6, start_date: "2026-06-16", end_date: "2026-06-30" });

async function onVacation(employee, days) {
  for (const day of days) {
    await db.Attendance.create({ employee_id: employee.id, date: `2026-06-${String(day).padStart(2, "0")}`, status: "vacation" });
  }
}

async function generate(period, employee) {
  const actor = await createActor({ role: "admin" });
  const res = await as(actor).post(`/payroll/${period.id}/generate`).send({});
  expect(res.status).toBe(201);
  const entry = await db.PayrollEntry.findOne({ where: { pay_period_id: period.id, employee_id: employee.id } });
  const lines = await db.PayrollLine.findAll({ where: { payroll_entry_id: entry.id } });
  const vacation = lines.find((l) => l.line_type === "vacation");
  return {
    gross: Number(entry.gross_amount),
    vacation: vacation ? { quantity: Number(vacation.quantity), subtotal: Number(vacation.subtotal) } : null,
  };
}

const WEEK_1 = [8, 9, 10, 11, 12, 13, 14];
const WEEK_4 = [22, 23, 24, 25, 26, 27, 28];

describe("POST /payroll/:payPeriodId/generate — vacaciones de sueldos fijos", () => {
  it("sin la variable, el mensualizado cobra además los dos días de fin de semana (sueldo/25)", async () => {
    const emp = await createEmployee({ pay_type: "monthly", monthly_salary: 900000 });
    await onVacation(emp, WEEK_1);

    const result = await generate(await secondHalf(), emp);

    expect(result.gross).toBe(972000);
    expect(result.vacation).toEqual({ quantity: 7, subtotal: 252000 });
  });

  it("con same_salary el mensualizado cobra exactamente su sueldo, con la línea de 5 días", async () => {
    process.env.FIXED_SALARY_VACATION_MODE = "same_salary";
    const emp = await createEmployee({ pay_type: "monthly", monthly_salary: 987654.33 });
    await onVacation(emp, WEEK_1);

    const result = await generate(await secondHalf(), emp);

    expect(result.gross).toBe(987654.33);
    expect(result.vacation).toEqual({ quantity: 5, subtotal: 197530.85 });
  });

  it("con same_salary el quincenal fijo cobra exactamente su sueldo de la quincena", async () => {
    process.env.FIXED_SALARY_VACATION_MODE = "same_salary";
    const emp = await createEmployee({ pay_type: "biweekly_fixed", monthly_salary: 493827.17 });
    await onVacation(emp, WEEK_4);

    const result = await generate(await secondHalf(), emp);

    expect(result.gross).toBe(493827.17);
    expect(result.vacation.quantity).toBe(5);
  });

  it("con same_salary no agrega la línea si las vacaciones caen solo en fin de semana", async () => {
    process.env.FIXED_SALARY_VACATION_MODE = "same_salary";
    const emp = await createEmployee({ pay_type: "monthly", monthly_salary: 900000 });
    await onVacation(emp, [13, 14]);

    const result = await generate(await secondHalf(), emp);

    expect(result.gross).toBe(900000);
    expect(result.vacation).toBeNull();
  });

  it.each(["legal", "same_salary"])("el jornalizado cobra los 7 días corridos en modo %s", async (mode) => {
    process.env.FIXED_SALARY_VACATION_MODE = mode;
    const emp = await createEmployee({ hourly_rate: 1000 });
    await onVacation(emp, WEEK_4);

    const result = await generate(await secondHalf(), emp);

    expect(result.vacation).toEqual({ quantity: 7, subtotal: 56000 });
  });
});
