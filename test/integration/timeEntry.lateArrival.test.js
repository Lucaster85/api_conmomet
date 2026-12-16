"use strict";
// Llegada tarde marcada en Carga de horas: crea la falta parcial en Presentismo (FLOWS.md §106).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let counter = 0;

const createEmployee = (overrides = {}) => {
  counter += 1;
  return db.Employee.create({
    name: "Ana",
    lastname: `Tarde${counter}`,
    dni: String(34000000 + counter),
    cuil: String(20340000000 + counter),
    hire_date: "2020-03-01",
    pay_type: "monthly",
    monthly_salary: 1000000,
    hourly_rate: 0,
    ...overrides,
  });
};

const writer = () => createActor({ permissions: ["time_entries_write", "attendance_write"] });

const load = (actor, employees, overrides = {}) =>
  as(actor).post("/time-entries").send({
    employee_ids: employees.map((e) => e.id),
    date: "2026-03-05",
    check_in: "10:00",
    check_out: "17:00",
    late_hours: 2,
    ...overrides,
  });

const absencesOf = (employee) => db.Attendance.findAll({ where: { employee_id: employee.id } });
const entriesOf = (employee) => db.TimeEntry.findAll({ where: { employee_id: employee.id } });

describe("POST /time-entries con llegada tarde", () => {
  it("carga las horas y la falta injustificada parcial", async () => {
    const employee = await createEmployee();

    const res = await load(await writer(), [employee]);

    expect(res.status).toBe(201);
    const [entry] = await entriesOf(employee);
    expect(entry.is_late).toBe(true);
    const [absence] = await absencesOf(employee);
    expect(absence.status).toBe("absent");
    expect(Number(absence.hours)).toBe(2);
  });

  it("la carga como justificada si se indica", async () => {
    const employee = await createEmployee({ pay_type: "biweekly_fixed" });

    await load(await writer(), [employee], { late_hours: 1.25, late_justified: true });

    const [absence] = await absencesOf(employee);
    expect(absence.status).toBe("justified");
    expect(Number(absence.hours)).toBe(1.25);
  });

  it("sin late_hours no toca Presentismo", async () => {
    const employee = await createEmployee();

    await load(await writer(), [employee], { late_hours: undefined, is_late: true });

    expect(await absencesOf(employee)).toHaveLength(0);
    expect(await entriesOf(employee)).toHaveLength(1);
  });

  it("rechaza a un jornalizado sin guardar la hora", async () => {
    const employee = await createEmployee({ pay_type: "hourly", hourly_rate: 1000 });

    const res = await load(await writer(), [employee]);

    expect(res.status).toBe(400);
    expect(await entriesOf(employee)).toHaveLength(0);
  });

  it("rechaza más de un empleado", async () => {
    const employees = [await createEmployee(), await createEmployee()];

    const res = await load(await writer(), employees);

    expect(res.status).toBe(400);
    expect(await entriesOf(employees[0])).toHaveLength(0);
  });

  it.each([0, 0.33, 9])("rechaza %s horas tarde", async (late_hours) => {
    const employee = await createEmployee();

    const res = await load(await writer(), [employee], { late_hours });

    expect(res.status).toBe(400);
  });

  it("si ya hay una falta ese día no guarda la hora", async () => {
    const employee = await createEmployee();
    await db.Attendance.create({ employee_id: employee.id, date: "2026-03-05", status: "absent" });

    const res = await load(await writer(), [employee]);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("ya tiene una falta injustificada");
    expect(await entriesOf(employee)).toHaveLength(0);
  });

  it("no suma a un parcial ya cargado: evita descontar dos veces", async () => {
    const employee = await createEmployee();
    await db.Attendance.create({ employee_id: employee.id, date: "2026-03-05", status: "absent", hours: 2 });

    const res = await load(await writer(), [employee]);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Se corrige desde Presentismo");
    expect(await absencesOf(employee)).toHaveLength(1);
  });

  it("si las horas se superponen no carga la falta", async () => {
    const employee = await createEmployee();
    const actor = await writer();
    await load(actor, [employee], { late_hours: undefined });

    const res = await load(actor, [employee]);

    expect(res.body.errors).toHaveLength(1);
    expect(await absencesOf(employee)).toHaveLength(0);
  });

  it("no carga nada en una quincena cerrada", async () => {
    const employee = await createEmployee();
    await db.PayPeriod.create({
      type: "first_half", status: "closed", month: 3, year: 2026,
      start_date: "2026-03-01", end_date: "2026-03-15",
    });

    const res = await load(await writer(), [employee]);

    expect(res.status).toBe(400);
    expect(await absencesOf(employee)).toHaveLength(0);
  });

  it("sin attendance_write no deja marcar la llegada tarde", async () => {
    const employee = await createEmployee();
    const actor = await createActor({ permissions: ["time_entries_write"] });

    const res = await load(actor, [employee]);

    expect(res.status).toBe(401);
    expect(await entriesOf(employee)).toHaveLength(0);
  });
});
