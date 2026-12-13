"use strict";
// Desglose de cada bolsa de horas en simples / al 50% / al 100% (FLOWS.md §102), para la barra del resumen del proyecto. Son horas REALES (sin ponderar);
// `consumed_hours` sigue siendo lo que consume el proyecto: simples + 1,5 x las del 50% + 2 x las del 100% (+ las manuales).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudgetItemType } = require("../factories/budget");
const { buildHourBuckets } = require("../../services/projectHoursService");

let counter = 0;

async function setup() {
  counter += 1;
  const client = await createClient();
  const project = await db.Project.create({ name: `Obra Desglose ${counter}`, code: `PD-${counter}-${Math.floor(Math.random() * 1e6)}`, client_id: client.id, status: "active", start_date: "2026-11-01" });
  const employee = await db.Employee.create({
    name: "Ana", lastname: `Desglose${counter}`, dni: String(35000000 + counter), cuil: String(20350000000 + counter), hire_date: "2024-01-01", hourly_rate: 1000,
  });
  const registrar = await createActor();
  const entry = (over) => db.TimeEntry.create({
    employee_id: employee.id, project_id: project.id, date: "2026-11-03", check_in: "08:00", check_out: "16:00", regular_hours: 8, status: "approved", registered_by: registrar.user.id, ...over,
  });
  return { project, entry, registrar };
}

const bucketOf = async (project, typeId = null) => (await buildHourBuckets([project.id])).get(project.id).hour_buckets.find((b) => b.budget_item_type_id === typeId);

describe("desglose de la bolsa en simples / 50% / 100%", () => {
  it("separa las horas simples de las que llevan recargo (están dentro de las trabajadas) y conserva el consumo ponderado", async () => {
    const { project, entry } = await setup();
    await entry({ regular_hours: 7, overtime_50_hours: 1 }); // 6 simples + 1 al 50%
    await entry({ date: "2026-11-04", regular_hours: 8, overtime_100_hours: 2 }); // 6 simples + 2 al 100%
    const bucket = await bucketOf(project);
    expect(bucket).toMatchObject({ consumed_hours_simple: 12, consumed_hours_ot50: 1, consumed_hours_ot100: 2 });
    // 12 + 1 x 1,5 + 2 x 2 = 17,5  (igual que total + 0,5 x ot50 + 1 x ot100 = 15 + 0,5 + 2)
    expect(bucket.consumed_hours).toBe(17.5);
  });

  it("las horas manuales suman al consumo pero no entran en el desglose de empleados", async () => {
    const { project, entry, registrar } = await setup();
    await entry({ regular_hours: 7, overtime_50_hours: 1 });
    await db.ProjectManualHour.create({ project_id: project.id, budget_item_type_id: null, hours: 2, date: "2026-11-02", description: "Manual", status: "active", created_by: registrar.user.id });
    const bucket = await bucketOf(project);
    expect(bucket).toMatchObject({ consumed_hours_simple: 6, consumed_hours_ot50: 1, consumed_hours_ot100: 0, consumed_hours_manual: 2 });
    expect(bucket.consumed_hours).toBe(7.5 + 2);
  });

  it("cada rubro tiene su propio desglose, y uno sin horas de empleados queda en cero", async () => {
    const { project, entry } = await setup();
    const montaje = await createBudgetItemType();
    const vacio = await createBudgetItemType();
    await db.ProjectHourBudget.create({ project_id: project.id, budget_item_type_id: vacio.id, budgeted_hours: 10 });
    await entry({ budget_item_type_id: montaje.id, regular_hours: 5, overtime_50_hours: 2 });
    expect(await bucketOf(project, montaje.id)).toMatchObject({ consumed_hours_simple: 3, consumed_hours_ot50: 2, consumed_hours_ot100: 0 });
    expect(await bucketOf(project, vacio.id)).toMatchObject({ consumed_hours_simple: 0, consumed_hours_ot50: 0, consumed_hours_ot100: 0, consumed_hours: 0 });
  });

  it("GET /projects/:id y GET /additionals/:id traen el desglose en hour_buckets", async () => {
    const { project, entry } = await setup();
    await entry({ regular_hours: 7, overtime_50_hours: 1 });
    const actor = await createActor({ permissions: ["projects_read", "additionals_read", "budgets_read"] });
    const res = await as(actor).get(`/projects/${project.id}`);
    expect(res.body.data.hour_buckets[0]).toMatchObject({ consumed_hours_simple: 6, consumed_hours_ot50: 1, consumed_hours_ot100: 0, consumed_hours: 7.5 });
    await project.update({ is_additional: true });
    const add = await as(actor).get(`/additionals/${project.id}`);
    expect(add.body.data.hour_buckets[0]).toMatchObject({ consumed_hours_simple: 6, consumed_hours_ot50: 1 });
  });
});
