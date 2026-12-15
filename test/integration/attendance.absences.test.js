"use strict";
// Presentismo carga solo faltas y respeta las quincenas cerradas (FLOWS.md §105).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let counter = 0;

const createEmployee = (overrides = {}) => {
  counter += 1;
  return db.Employee.create({
    name: "Ana",
    lastname: `Pres${counter}`,
    dni: String(32000000 + counter),
    cuil: String(20320000000 + counter),
    hire_date: "2020-03-01",
    pay_type: "monthly",
    monthly_salary: 1000000,
    hourly_rate: 0,
    ...overrides,
  });
};

const createPeriod = (type, status, month = 3) =>
  db.PayPeriod.create({
    type,
    status,
    month,
    year: 2026,
    start_date: `2026-0${month}-${type === "first_half" ? "01" : "16"}`,
    end_date: `2026-0${month}-${type === "first_half" ? "15" : "31"}`,
  });

const writer = () => createActor({ permissions: ["attendance_read", "attendance_write", "attendance_update"] });

const load = (actor, employee, overrides = {}) =>
  as(actor).post("/attendance").send({ employee_id: employee.id, date: "2026-03-05", status: "absent", ...overrides });

describe("POST /attendance", () => {
  it("carga una falta injustificada parcial de un mensualizado", async () => {
    const actor = await writer();
    const employee = await createEmployee();

    const res = await load(actor, employee, { hours: 2.5 });

    expect(res.status).toBe(201);
    expect(Number(res.body.data.hours)).toBe(2.5);
  });

  it("guarda como día completo un parcial de 8 horas", async () => {
    const actor = await writer();
    const employee = await createEmployee({ pay_type: "biweekly_fixed" });

    const res = await load(actor, employee, { status: "justified", hours: 8 });

    expect(res.status).toBe(201);
    expect(res.body.data.hours).toBeNull();
  });

  it.each(["vacation", "medical_leave"])("rechaza %s: se carga desde Licencias", async (status) => {
    const actor = await writer();
    const employee = await createEmployee();

    const res = await load(actor, employee, { status });

    expect(res.status).toBe(400);
  });

  it("rechaza minutos que no son múltiplo de 15", async () => {
    const actor = await writer();
    const employee = await createEmployee();

    const res = await load(actor, employee, { hours: 0.33 });

    expect(res.status).toBe(400);
  });

  it("rechaza horas parciales de un jornalizado", async () => {
    const actor = await writer();
    const employee = await createEmployee({ pay_type: "hourly", hourly_rate: 1000 });

    const res = await load(actor, employee, { hours: 2 });

    expect(res.status).toBe(400);
  });

  it("no deja cargar dos registros el mismo día", async () => {
    const actor = await writer();
    const employee = await createEmployee();
    await load(actor, employee, { hours: 1 });

    const res = await load(actor, employee, { hours: 2 });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("ya tiene una falta injustificada");
  });

  it.each(["closed", "paid"])("bloquea a un quincenal en una quincena %s", async (status) => {
    const actor = await writer();
    const employee = await createEmployee({ pay_type: "biweekly_fixed" });
    await createPeriod("first_half", status);

    const res = await load(actor, employee);

    expect(res.status).toBe(400);
  });

  it("deja cargar a un mensualizado con la 1ª quincena cerrada y la 2ª abierta", async () => {
    const actor = await writer();
    const employee = await createEmployee();
    await createPeriod("first_half", "paid");
    await createPeriod("second_half", "open");

    const res = await load(actor, employee);

    expect(res.status).toBe(201);
  });

  it("bloquea a un mensualizado si la 2ª quincena del mes está cerrada, aunque la fecha sea de la 1ª", async () => {
    const actor = await writer();
    const employee = await createEmployee();
    await createPeriod("second_half", "closed");

    const res = await load(actor, employee);

    expect(res.status).toBe(400);
  });

  it("rechaza sin attendance_write", async () => {
    const actor = await createActor({ permissions: ["attendance_read"] });
    const employee = await createEmployee();

    const res = await load(actor, employee);

    expect(res.status).toBe(401);
  });
});

describe("PUT /attendance/:id", () => {
  const put = (actor, record, body) => as(actor).put(`/attendance/${record.id}`).send(body);
  const record = (employee, overrides = {}) =>
    db.Attendance.create({ employee_id: employee.id, date: "2026-03-05", status: "absent", ...overrides });

  it("cambia una falta a justificada", async () => {
    const actor = await writer();
    const att = await record(await createEmployee());

    const res = await put(actor, att, { status: "justified", hours: 3 });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("justified");
  });

  it("no toca un registro de vacaciones", async () => {
    const actor = await writer();
    const att = await record(await createEmployee(), { status: "vacation" });

    const res = await put(actor, att, { status: "absent" });

    expect(res.status).toBe(400);
  });

  it("no toca un registro generado por una solicitud", async () => {
    const actor = await writer();
    const att = await record(await createEmployee(), {
      status: "justified",
      notes: "Generado automáticamente — Solicitud #7",
    });

    const res = await put(actor, att, { status: "absent" });

    expect(res.status).toBe(400);
  });

  it("bloquea en una quincena cerrada", async () => {
    const actor = await writer();
    const att = await record(await createEmployee({ pay_type: "biweekly_fixed" }));
    await createPeriod("first_half", "closed");

    const res = await put(actor, att, { status: "justified" });

    expect(res.status).toBe(400);
  });
});

describe("DELETE /attendance/:id", () => {
  const record = (employee, overrides = {}) =>
    db.Attendance.create({ employee_id: employee.id, date: "2026-03-05", status: "absent", ...overrides });
  const remove = (actor, att) => as(actor).delete(`/attendance/${att.id}`);

  it("elimina una falta", async () => {
    const actor = await writer();
    const att = await record(await createEmployee());

    const res = await remove(actor, att);

    expect(res.status).toBe(200);
    expect(await db.Attendance.findByPk(att.id)).toBeNull();
  });

  it("elimina una licencia médica cargada directo, sin solicitud", async () => {
    const actor = await writer();
    const att = await record(await createEmployee(), { status: "medical_leave" });

    const res = await remove(actor, att);

    expect(res.status).toBe(200);
  });

  it("no elimina un registro generado por una solicitud", async () => {
    const actor = await writer();
    const att = await record(await createEmployee(), {
      status: "vacation",
      notes: "Generado automáticamente — Solicitud #7",
    });

    const res = await remove(actor, att);

    expect(res.status).toBe(400);
  });

  it("bloquea en una quincena pagada", async () => {
    const actor = await writer();
    const att = await record(await createEmployee({ pay_type: "biweekly_fixed" }));
    await createPeriod("first_half", "paid");

    const res = await remove(actor, att);

    expect(res.status).toBe(400);
  });

  it("rechaza sin attendance_update", async () => {
    const actor = await createActor({ permissions: ["attendance_read", "attendance_write"] });
    const att = await record(await createEmployee());

    const res = await remove(actor, att);

    expect(res.status).toBe(401);
  });

  it("permite al admin (admin_granted)", async () => {
    const actor = await createActor({ role: "admin" });
    const att = await record(await createEmployee());

    const res = await remove(actor, att);

    expect(res.status).toBe(200);
  });
});
