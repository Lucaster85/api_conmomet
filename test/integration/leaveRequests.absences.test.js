"use strict";
// Licencias carga solo licencias y vacaciones, y respeta las quincenas cerradas (FLOWS.md §105).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

let counter = 0;

const createEmployee = () => {
  counter += 1;
  return db.Employee.create({
    name: "Ana",
    lastname: `Lic${counter}`,
    dni: String(33000000 + counter),
    cuil: String(20330000000 + counter),
    hire_date: "2020-03-01",
    pay_type: "biweekly_fixed",
    monthly_salary: 500000,
    hourly_rate: 0,
  });
};

const actorFor = () =>
  createActor({ permissions: ["leave_requests_read", "leave_requests_write", "leave_requests_update"] });

const createRequest = (employee, overrides = {}) =>
  db.LeaveRequest.create({
    employee_id: employee.id,
    leave_type: "vacation",
    start_date: "2026-03-14",
    end_date: "2026-03-17",
    total_days: 4,
    status: "pending",
    ...overrides,
  });

const closePeriod = () =>
  db.PayPeriod.create({
    type: "first_half", status: "paid", month: 3, year: 2026,
    start_date: "2026-03-01", end_date: "2026-03-15",
  });

describe("POST /leave-requests", () => {
  const post = (actor, employee, leave_type) =>
    as(actor).post("/leave-requests").send({
      employee_id: employee.id, leave_type, start_date: "2026-03-02", end_date: "2026-03-02",
    });

  it("rechaza una falta justificada: se carga en Presentismo", async () => {
    const res = await post(await actorFor(), await createEmployee(), "justified");

    expect(res.status).toBe(400);
  });

  it("acepta una licencia especial", async () => {
    const res = await post(await actorFor(), await createEmployee(), "other");

    expect(res.status).toBe(201);
  });
});

describe("PUT /leave-requests/:id/approve", () => {
  const approve = (actor, request) => as(actor).put(`/leave-requests/${request.id}/approve`);

  it("la licencia especial genera faltas justificadas", async () => {
    const employee = await createEmployee();
    const request = await createRequest(employee, { leave_type: "other" });

    const res = await approve(await actorFor(), request);

    expect(res.status).toBe(200);
    const records = await db.Attendance.findAll({ where: { employee_id: employee.id } });
    expect(records).toHaveLength(4);
    expect(records.every((r) => r.status === "justified")).toBe(true);
  });

  it("pisa las horas de una falta parcial del mismo día", async () => {
    const employee = await createEmployee();
    await db.Attendance.create({ employee_id: employee.id, date: "2026-03-14", status: "absent", hours: 2 });
    const request = await createRequest(employee, { leave_type: "medical_leave" });

    await approve(await actorFor(), request);

    const record = await db.Attendance.findOne({ where: { employee_id: employee.id, date: "2026-03-14" } });
    expect(record.status).toBe("medical_leave");
    expect(record.hours).toBeNull();
  });

  it("reemplaza todos los parciales de un día, no solo uno", async () => {
    const employee = await createEmployee();
    for (const hours of [1, 2]) {
      await db.Attendance.create({ employee_id: employee.id, date: "2026-03-14", status: "absent", hours });
    }
    const request = await createRequest(employee, { leave_type: "medical_leave" });

    await approve(await actorFor(), request);

    const records = await db.Attendance.findAll({ where: { employee_id: employee.id, date: "2026-03-14" } });
    expect(records.map((r) => r.status)).toEqual(["medical_leave"]);
  });

  it("no aprueba si algún día cae en una quincena pagada", async () => {
    const employee = await createEmployee();
    const request = await createRequest(employee);
    await closePeriod();

    const res = await approve(await actorFor(), request);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("14/03/2026");
    expect((await request.reload()).status).toBe("pending");
  });
});

describe("PUT /leave-requests/:id/cancel", () => {
  const cancel = (actor, request) => as(actor).put(`/leave-requests/${request.id}/cancel`);

  it("no cancela una aprobada que toca una quincena pagada", async () => {
    const request = await createRequest(await createEmployee(), { status: "approved" });
    await closePeriod();

    const res = await cancel(await actorFor(), request);

    expect(res.status).toBe(400);
  });

  it("cancela una pendiente aunque la quincena esté pagada", async () => {
    const request = await createRequest(await createEmployee());
    await closePeriod();

    const res = await cancel(await actorFor(), request);

    expect(res.status).toBe(200);
  });
});
