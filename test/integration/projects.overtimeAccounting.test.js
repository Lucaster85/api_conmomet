"use strict";
// Horas con recargo (FLOWS.md §100): TimeEntry.regular_hours es el TOTAL trabajado (salida − entrada) y las horas al 50% / 100% son un SUBCONJUNTO de ese total que
// lleva recargo, no horas de más. 7 hs con 1 al 50% cuentan 7,5 en el proyecto (6 simples + 1 × 1,5); con 1 al 100%, 8 (6 + 1 × 2).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient } = require("../factories/budget");
const { sumConsumedHoursByType } = require("../../services/projectHoursService");

let counter = 0;

async function setup() {
  counter += 1;
  const client = await createClient();
  const project = await db.Project.create({ name: `Obra Extras ${counter}`, code: `PE-${counter}-${Math.floor(Math.random() * 1e6)}`, client_id: client.id, status: "active", start_date: "2026-11-01" });
  const employee = await db.Employee.create({
    name: "Ana", lastname: `Extras${counter}`, dni: String(33000000 + counter), cuil: String(20330000000 + counter), hire_date: "2024-01-01", hourly_rate: 1000,
  });
  const registrar = await createActor();
  const entry = (over) => db.TimeEntry.create({
    employee_id: employee.id, project_id: project.id, date: "2026-11-03", check_in: "10:00", check_out: "17:00", regular_hours: 7, status: "approved", registered_by: registrar.user.id, ...over,
  });
  return { project, entry };
}

const consumed = async (project) => {
  const byType = (await sumConsumedHoursByType([project.id])).get(project.id);
  return [...byType.values()].reduce((a, b) => a + b, 0);
};

describe("horas consumidas de un proyecto con horas con recargo", () => {
  it("7 hs de 10:00 a 17:00 con 1 al 50% suman 7,5", async () => {
    const { project, entry } = await setup();
    await entry({ overtime_50_hours: 1 });
    expect(await consumed(project)).toBe(7.5);
  });

  it("con 1 al 100% suman 8", async () => {
    const { project, entry } = await setup();
    await entry({ overtime_100_hours: 1 });
    expect(await consumed(project)).toBe(8);
  });

  it("sin recargo suman las horas trabajadas, y las pendientes o anuladas no cuentan", async () => {
    const { project, entry } = await setup();
    await entry({});
    await entry({ check_in: "08:00", check_out: "10:00", regular_hours: 2, status: "pending" });
    await entry({ check_in: "18:00", check_out: "20:00", regular_hours: 2, status: "voided" });
    expect(await consumed(project)).toBe(7);
  });
});

describe("GET /projects/:id — costo de mano de obra consumido", () => {
  it("cuenta las horas trabajadas más el recargo, sin sumar las horas con recargo dos veces", async () => {
    const { project, entry } = await setup();
    await entry({ overtime_50_hours: 1 });
    await entry({ date: "2026-11-04", overtime_100_hours: 2 });
    const actor = await createActor({ permissions: ["projects_read"] });
    const res = await as(actor).get(`/projects/${project.id}`);
    expect(res.status).toBe(200);
    // $1.000 la hora: (7 + 0,5 × 1) + (7 + 1 × 2) = 7,5 + 9 = 16,5 hs ponderadas.
    expect(res.body.data.consumed_cost_labor).toBe(16500);
    expect(res.body.data.consumed_hours_own).toBe(16.5);
  });
});
