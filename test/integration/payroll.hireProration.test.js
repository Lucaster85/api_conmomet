"use strict";
// Sueldo fijo en el período de ingreso: sueldo mensual / 30 x días corridos desde el ingreso.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

const originalMode = process.env.FIXED_SALARY_VACATION_MODE;
beforeEach(() => { delete process.env.FIXED_SALARY_VACATION_MODE; });
afterAll(() => {
  if (originalMode === undefined) delete process.env.FIXED_SALARY_VACATION_MODE;
  else process.env.FIXED_SALARY_VACATION_MODE = originalMode;
});

let seq = 0;
async function createEmployee(extra = {}) {
  seq += 1;
  const n = Math.floor(Math.random() * 900000) + seq;
  return db.Employee.create({
    name: "Juan", lastname: `Pérez${seq}`, dni: String(30000000 + n), cuil: String(20300000000 + n),
    hourly_rate: 0, status: "active", ...extra,
  });
}
const monthly = (hire_date) => createEmployee({ pay_type: "monthly", monthly_salary: 900000, hire_date });
const biweekly = (hire_date) => createEmployee({ pay_type: "biweekly_fixed", monthly_salary: 450000, hire_date });

const firstHalf = () => db.PayPeriod.create({ type: "first_half", year: 2026, month: 12, start_date: "2026-12-01", end_date: "2026-12-15" });
const secondHalf = () => db.PayPeriod.create({ type: "second_half", year: 2026, month: 12, start_date: "2026-12-16", end_date: "2026-12-31" });

async function generate(period, employee) {
  const actor = await createActor({ role: "admin" });
  const res = await as(actor).post(`/payroll/${period.id}/generate`).send({});
  expect(res.status).toBe(201);
  const entry = await db.PayrollEntry.findOne({ where: { pay_period_id: period.id, employee_id: employee.id } });
  const lines = await db.PayrollLine.findAll({ where: { payroll_entry_id: entry.id } });
  const base = lines.find((l) => l.line_type === "fixed");
  return { gross: Number(entry.gross_amount), label: base ? base.label : null, base: base ? Number(base.subtotal) : null };
}

describe("POST /payroll/:payPeriodId/generate — mensualizado que ingresa a mitad de mes", () => {
  it.each([
    ["2026-12-15", 510000, "Sueldo base (17 días desde el ingreso)"],
    ["2026-12-16", 480000, "Sueldo base (16 días desde el ingreso)"],
    ["2026-12-31", 30000, "Sueldo base (1 día desde el ingreso)"],
  ])("con ingreso el %s cobra %i", async (hireDate, expected, label) => {
    const emp = await monthly(hireDate);
    expect(await generate(await secondHalf(), emp)).toEqual({ gross: expected, base: expected, label });
  });

  it.each(["2020-01-01", "2026-12-01", "2026-12-02"])("con ingreso el %s cobra el sueldo entero", async (hireDate) => {
    const emp = await monthly(hireDate);
    expect(await generate(await secondHalf(), emp)).toEqual({ gross: 900000, base: 900000, label: "Sueldo base" });
  });

  it("no cobra sueldo si ingresa después del fin del período", async () => {
    const emp = await monthly("2027-01-04");
    expect(await generate(await secondHalf(), emp)).toEqual({ gross: 0, base: null, label: null });
  });

  it("las horas extra se pagan a la tarifa del sueldo completo", async () => {
    const emp = await monthly("2026-12-15");
    const { user } = await createActor({ role: "admin" });
    await db.TimeEntry.create({
      employee_id: emp.id, date: "2026-12-16", check_in: "08:00", check_out: "18:00", regular_hours: 10,
      overtime_100_hours: 2, status: "approved", registered_by: user.id,
    });
    const full = await monthly("2020-01-01");
    await db.TimeEntry.create({
      employee_id: full.id, date: "2026-12-16", check_in: "08:00", check_out: "18:00", regular_hours: 10,
      overtime_100_hours: 2, status: "approved", registered_by: user.id,
    });
    const period = await secondHalf();
    const hired = await generate(period, emp);
    const other = await generate(period, full);

    expect(other.gross - other.base).toBeGreaterThan(0);
    expect(hired.gross - hired.base).toBe(other.gross - other.base);
  });

  it("con vacaciones en modo same_salary el total sigue siendo el sueldo prorrateado", async () => {
    process.env.FIXED_SALARY_VACATION_MODE = "same_salary";
    const emp = await monthly("2026-12-15");
    for (const day of [28, 29]) await db.Attendance.create({ employee_id: emp.id, date: `2026-12-${day}`, status: "vacation" });

    expect(await generate(await secondHalf(), emp)).toMatchObject({ gross: 510000, base: 438000 });
  });
});

describe("POST /payroll/:payPeriodId/generate — quincenal fijo que ingresa a mitad de quincena", () => {
  it("en la primera quincena cobra los días desde el ingreso", async () => {
    const emp = await biweekly("2026-12-11");
    expect(await generate(await firstHalf(), emp)).toEqual({ gross: 150000, base: 150000, label: "Sueldo base (5 días desde el ingreso)" });
  });

  it("en la quincena siguiente al ingreso cobra el sueldo entero", async () => {
    const emp = await biweekly("2026-12-11");
    expect(await generate(await secondHalf(), emp)).toEqual({ gross: 450000, base: 450000, label: "Sueldo base" });
  });

  it("en una segunda quincena de 16 días nunca supera el sueldo", async () => {
    const emp = await biweekly("2026-12-17");
    expect((await generate(await secondHalf(), emp)).gross).toBe(450000);
  });
});
