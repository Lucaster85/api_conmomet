"use strict";
// Vehículos utilizados en un proyecto / adicional según la Carga de Horas (FLOWS.md §118).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient } = require("../factories/budget");

let counter = 0;

async function setup() {
  counter += 1;
  const client = await createClient();
  const suffix = `${counter}-${Math.floor(Math.random() * 1e6)}`;
  const project = await db.Project.create({ name: "Obra Grúas", code: `PV-${suffix}`, client_id: client.id, status: "active" });
  const additional = await db.Project.create({ name: "Adicional Grúas", code: `AV-${suffix}`, client_id: client.id, status: "active", parent_id: project.id, is_additional: true });
  const registrar = await createActor();
  const employees = await Promise.all([1, 2].map((n) => db.Employee.create({
    name: "Ana", lastname: `Grúa${counter}-${n}`, dni: String(36000000 + counter * 10 + n), cuil: String(20360000000 + counter * 10 + n), hire_date: "2024-01-01", hourly_rate: 1000,
  })));
  const [crane, truck] = await Promise.all(["GR", "CA"].map((prefix) => db.Vehicle.create({ brand: "Marca", model: prefix, plate: `${prefix}-${suffix}`, type: "crane" })));
  const entry = (over) => db.TimeEntry.create({
    employee_id: employees[0].id, project_id: project.id, vehicle_id: crane.id, date: "2026-11-03", check_in: "08:00", check_out: "16:00", regular_hours: 8,
    status: "approved", registered_by: registrar.user.id, ...over,
  });
  const actor = await createActor({ permissions: ["projects_read", "additionals_read"] });
  const getProject = async () => (await as(actor).get(`/projects/${project.id}`)).body.data;
  return { project, additional, employees, crane, truck, entry, actor, getProject };
}

describe("vehículos utilizados", () => {
  it("devuelve una fila por vehículo, de más a menos horas, con días y primer / último uso (sin pedir budgets_read)", async () => {
    const { project, crane, truck, entry, getProject } = await setup();
    await entry({ vehicle_id: truck.id, date: "2026-11-05", check_out: "10:00", regular_hours: 2 });
    await entry({ date: "2026-11-06" });
    await entry({ date: "2026-11-03" });
    await entry({ vehicle_id: null, date: "2026-11-10" });

    const { vehicle_usage_own: usage } = await getProject();
    expect(usage).toEqual([
      { vehicle: { id: crane.id, brand: "Marca", model: "GR", plate: crane.plate, type: "crane", deleted: false }, hours: 16, days: 2, first_date: "2026-11-03", last_date: "2026-11-06", projects: [{ id: project.id, code: project.code }] },
      { vehicle: { id: truck.id, brand: "Marca", model: "CA", plate: truck.plate, type: "crane", deleted: false }, hours: 2, days: 1, first_date: "2026-11-05", last_date: "2026-11-05", projects: [{ id: project.id, code: project.code }] },
    ]);
  });

  it("dos empleados con el mismo vehículo a la misma hora cuentan una sola vez", async () => {
    const { employees, entry, getProject } = await setup();
    await entry();
    await entry({ employee_id: employees[1].id, check_in: "12:00", check_out: "18:00", regular_hours: 6 });
    const { vehicle_usage_own: usage } = await getProject();
    expect(usage[0]).toMatchObject({ hours: 10, days: 1 });
  });

  it("separa lo propio de lo que incluye a los adicionales, y la ficha del adicional muestra solo lo suyo", async () => {
    const { project, additional, crane, truck, entry, actor, getProject } = await setup();
    await entry();
    await entry({ project_id: additional.id, date: "2026-11-04" });
    await entry({ project_id: additional.id, vehicle_id: truck.id, date: "2026-11-04" });

    const data = await getProject();
    expect(data.vehicle_usage_own.map((u) => [u.vehicle.id, u.hours])).toEqual([[crane.id, 8]]);
    expect(data.vehicle_usage_total.map((u) => [u.vehicle.id, u.hours])).toEqual([[crane.id, 16], [truck.id, 8]]);
    expect(data.vehicle_usage_total[0].projects.map((p) => p.id).sort((a, b) => a - b)).toEqual([project.id, additional.id]);

    const ficha = (await as(actor).get(`/additionals/${additional.id}`)).body.data;
    expect(ficha.vehicle_usage_own).toHaveLength(2);
    expect(ficha.vehicle_usage_own.every((u) => u.hours === 8)).toBe(true);
  });

  it("no cuenta las horas pendientes ni las anuladas", async () => {
    const { entry, getProject } = await setup();
    await entry({ status: "pending" });
    await entry({ status: "voided", date: "2026-11-04" });
    const data = await getProject();
    expect(data.vehicle_usage_own).toEqual([]);
    expect(data.vehicle_usage_total).toEqual([]);
  });

  it("sigue mostrando un vehículo eliminado, marcado como tal", async () => {
    const { crane, entry, getProject } = await setup();
    await entry();
    await crane.destroy();
    const { vehicle_usage_own: usage } = await getProject();
    expect(usage[0].vehicle).toMatchObject({ id: crane.id, plate: crane.plate, deleted: true });
  });
});
