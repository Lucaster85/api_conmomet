"use strict";
// Feriado no trabajado ("Feriado NT") de los jornalizados: no se paga si es anterior al ingreso ni
// si cae en un día de vacaciones, que ya se paga en la línea "Vacaciones" (días corridos).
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
    hire_date: "2020-01-01", hourly_rate: 1000, pay_type: "hourly", status: "active", ...extra,
  });
}

// Martes 8/12/2026.
const holiday = (date = "2026-12-08", name = "Inmaculada Concepción") => db.Holiday.create({ date, name });
const firstHalf = () => db.PayPeriod.create({ type: "first_half", year: 2026, month: 12, start_date: "2026-12-01", end_date: "2026-12-15" });
async function work(employee, date) {
  const actor = await createActor({ role: "admin" });
  return db.TimeEntry.create({
    employee_id: employee.id, date, check_in: "08:00", check_out: "16:00", regular_hours: 8, status: "approved", registered_by: actor.user.id,
  });
}

async function onVacation(employee, from, to) {
  for (let day = from; day <= to; day += 1) {
    await db.Attendance.create({ employee_id: employee.id, date: `2026-12-${String(day).padStart(2, "0")}`, status: "vacation" });
  }
}

async function generate(period, employee) {
  const actor = await createActor({ role: "admin" });
  const res = await as(actor).post(`/payroll/${period.id}/generate`).send({});
  expect(res.status).toBe(201);
  const entry = await db.PayrollEntry.findOne({ where: { pay_period_id: period.id, employee_id: employee.id } });
  const lines = await db.PayrollLine.findAll({ where: { payroll_entry_id: entry.id } });
  const find = (label) => {
    const line = lines.find((l) => l.label === label);
    return line ? { quantity: Number(line.quantity), subtotal: Number(line.subtotal) } : null;
  };
  return { gross: Number(entry.gross_amount), nonWorked: find("Feriado NT"), worked: find("Feriado T"), vacation: find("Vacaciones") };
}

describe("POST /payroll/:payPeriodId/generate — feriados y fecha de ingreso", () => {
  it("no paga el feriado anterior al ingreso: solo el día trabajado", async () => {
    await holiday();
    const emp = await createEmployee({ hire_date: "2026-12-15" });
    await work(emp, "2026-12-15");

    const result = await generate(await firstHalf(), emp);

    expect(result.nonWorked).toBeNull();
    expect(result.gross).toBe(8000);
  });

  it("paga el feriado si ingresó ese mismo día", async () => {
    await holiday();
    const emp = await createEmployee({ hire_date: "2026-12-08" });

    const result = await generate(await firstHalf(), emp);

    expect(result.nonWorked).toEqual({ quantity: 8, subtotal: 8000 });
  });

  it("sigue pagando el feriado no trabajado a quien ya era empleado", async () => {
    await holiday();
    const emp = await createEmployee();
    await work(emp, "2026-12-09");

    const result = await generate(await firstHalf(), emp);

    expect(result.nonWorked).toEqual({ quantity: 8, subtotal: 8000 });
    expect(result.gross).toBe(16000);
  });

  it("al regenerar un borrador que lo había pagado de más, lo saca", async () => {
    await holiday();
    const emp = await createEmployee({ hire_date: "2026-12-01" });
    await work(emp, "2026-12-15");
    const period = await firstHalf();
    expect((await generate(period, emp)).gross).toBe(16000);

    await emp.update({ hire_date: "2026-12-15" });

    expect((await generate(period, emp)).gross).toBe(8000);
  });
});

describe("POST /payroll/:payPeriodId/generate — feriado dentro de las vacaciones", () => {
  it("el jornalizado cobra los 7 días corridos y no el feriado aparte", async () => {
    await holiday();
    const emp = await createEmployee();
    await onVacation(emp, 7, 13);

    const result = await generate(await firstHalf(), emp);

    expect(result.vacation).toEqual({ quantity: 7, subtotal: 56000 });
    expect(result.nonWorked).toBeNull();
    expect(result.gross).toBe(56000);
  });

  it("con otro feriado fuera de las vacaciones, paga solo ese", async () => {
    await holiday();
    await holiday("2026-12-14", "Feriado puente");
    const emp = await createEmployee();
    await onVacation(emp, 7, 13);

    const result = await generate(await firstHalf(), emp);

    expect(result.nonWorked).toEqual({ quantity: 8, subtotal: 8000 });
    expect(result.gross).toBe(64000);
  });

  // Modo legal: el sueldo más sábado y domingo a (2 x 1.000.000) / 25; el feriado no suma.
  it.each([["legal", 1160000], ["same_salary", 1000000]])(
    "el quincenal fijo no cobra nada extra por el feriado en modo %s",
    async (mode, expected) => {
      process.env.FIXED_SALARY_VACATION_MODE = mode;
      await holiday();
      const emp = await createEmployee({ pay_type: "biweekly_fixed", hourly_rate: 0, monthly_salary: 1000000 });
      await onVacation(emp, 7, 13);

      const result = await generate(await firstHalf(), emp);

      expect(result.nonWorked).toBeNull();
      expect(result.gross).toBe(expected);
    }
  );
});

describe("GET /payroll/:payPeriodId — datos para fechar los feriados", () => {
  it("devuelve la fecha de ingreso del empleado", async () => {
    const emp = await createEmployee({ hire_date: "2026-12-15" });
    await work(emp, "2026-12-15");
    const period = await firstHalf();
    await generate(period, emp);

    const actor = await createActor({ role: "admin" });
    const res = await as(actor).get(`/payroll/${period.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data[0].employee.hire_date).toBe("2026-12-15");
  });
});
