"use strict";
// Rubros que no suman al total de horas del proyecto (FLOWS.md §101): el flag vive en el rubro (BudgetItemType.counts_in_project_total) y deja la bolsa de ese rubro
// (por ejemplo, horas de grúa) con su propia barra pero afuera del total propio, el consolidado, el listado de adicionales y el avance de Facturación.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudgetItemType } = require("../factories/budget");
const { buildHourBuckets } = require("../../services/projectHoursService");

let counter = 0;

async function createProject(overrides = {}) {
  counter += 1;
  const client = await createClient();
  return db.Project.create({
    name: `Proyecto Rubros ${counter}`, code: `PR-${counter}-${Math.floor(Math.random() * 1e6)}`, client_id: client.id, status: "active", start_date: "2026-11-01", ...overrides,
  });
}

const addBucket = (project, itemType, hours) => db.ProjectHourBudget.create({
  project_id: project.id, budget_item_type_id: itemType ? itemType.id : null, budgeted_hours: hours,
});

const addEmployeeHours = async (project, itemType, hours) => {
  counter += 1;
  const employee = await db.Employee.create({
    name: "Ana", lastname: `Rubros${counter}`, dni: String(34000000 + counter), cuil: String(20340000000 + counter), hire_date: "2024-01-01", hourly_rate: 1000,
  });
  const registrar = await createActor();
  return db.TimeEntry.create({
    employee_id: employee.id, project_id: project.id, budget_item_type_id: itemType ? itemType.id : null,
    date: "2026-11-03", check_in: "08:00", check_out: "16:00", regular_hours: hours, status: "approved", registered_by: registrar.user.id,
  });
};

// Proyecto con 100 hs generales presupuestadas (8 cargadas) y un rubro de grúa con 50 presupuestadas (10 cargadas).
async function projectWithCrane({ countsInTotal = false, overrides = {} } = {}) {
  const crane = await createBudgetItemType({ name: `Hs Grúa ${counter + 1}`, counts_in_project_total: countsInTotal });
  const project = await createProject(overrides);
  await addBucket(project, null, 100);
  await addBucket(project, crane, 50);
  await addEmployeeHours(project, null, 8);
  await addEmployeeHours(project, crane, 10);
  return { project, crane };
}

describe("buildHourBuckets con un rubro que no suma al total", () => {
  it("las horas del rubro quedan afuera de los totales (consumido y presupuestado) pero conservan su barra", async () => {
    const { project, crane } = await projectWithCrane();
    const own = (await buildHourBuckets([project.id])).get(project.id);
    expect(own.consumed_hours_total).toBe(8);
    expect(own.budgeted_hours_total).toBe(100);
    const bucket = own.hour_buckets.find((b) => b.budget_item_type_id === crane.id);
    expect(bucket).toMatchObject({ counts_in_total: false, consumed_hours: 10, budgeted_hours: 50 });
    expect(own.hour_buckets.find((b) => b.budget_item_type_id === null).counts_in_total).toBe(true);
  });

  it("un rubro que sí suma (el comportamiento de siempre) entra en los totales", async () => {
    const { project, crane } = await projectWithCrane({ countsInTotal: true });
    const own = (await buildHourBuckets([project.id])).get(project.id);
    expect(own.consumed_hours_total).toBe(18);
    expect(own.budgeted_hours_total).toBe(150);
    expect(own.hour_buckets.find((b) => b.budget_item_type_id === crane.id).counts_in_total).toBe(true);
  });

  it("un rubro con horas pero sin bolsa presupuestada tampoco suma si está excluido", async () => {
    const crane = await createBudgetItemType({ counts_in_project_total: false });
    const project = await createProject();
    await addEmployeeHours(project, crane, 6);
    const own = (await buildHourBuckets([project.id])).get(project.id);
    expect(own.consumed_hours_total).toBe(0);
    expect(own.hour_buckets[0]).toMatchObject({ consumed_hours: 6, counts_in_total: false });
  });
});

describe("totales del proyecto con un rubro que no suma", () => {
  it("GET /projects/:id: total propio y consolidado (con adicionales) sin el rubro excluido", async () => {
    const { project, crane } = await projectWithCrane();
    const additional = await createProject({ parent_id: project.id, is_additional: true });
    await addBucket(additional, null, 20);
    await addEmployeeHours(additional, null, 5);
    await addEmployeeHours(additional, crane, 3);
    const actor = await createActor({ permissions: ["projects_read", "budgets_read"] });
    const res = await as(actor).get(`/projects/${project.id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ consumed_hours_own: 8, budgeted_hours_own: 100, consumed_hours_total: 13, budgeted_hours_total: 120 });
    expect(res.body.data.hour_buckets.find((b) => b.budget_item_type_id === crane.id)).toMatchObject({ counts_in_total: false, consumed_hours: 10 });
  });

  it("GET /projects: el listado usa los mismos totales", async () => {
    const { project } = await projectWithCrane();
    const actor = await createActor({ permissions: ["projects_read", "budgets_read"] });
    const res = await as(actor).get("/projects");
    const row = res.body.data.find((p) => p.id === project.id);
    expect(row).toMatchObject({ consumed_hours_own: 8, budgeted_hours_own: 100 });
  });

  it("el listado y el detalle de adicionales tampoco suman el rubro excluido", async () => {
    const { project: additional } = await projectWithCrane({ overrides: { is_additional: true } });
    const actor = await createActor({ permissions: ["additionals_read", "budgets_read"] });
    const list = await as(actor).get("/additionals");
    expect(list.body.data.find((a) => a.id === additional.id).consumed_hours_own).toBe(8);
    const detail = await as(actor).get(`/additionals/${additional.id}`);
    expect(detail.body.data.consumed_hours_own).toBe(8);
  });
});

describe("rubros: el flag se guarda desde el ABM", () => {
  it("por defecto un rubro nuevo suma al total, y se puede crear y cambiar para que no sume", async () => {
    const actor = await createActor({ permissions: ["budget_item_types_write", "budget_item_types_update", "budget_item_types_read"] });
    const created = await as(actor).post("/budget-item-types").send({ name: `Rubro A ${Math.random()}`, unit_type: "hours" });
    expect(created.status).toBe(201);
    expect(created.body.data.counts_in_project_total).toBe(true);
    const excluded = await as(actor).post("/budget-item-types").send({ name: `Hs Grúa ${Math.random()}`, unit_type: "hours", counts_in_project_total: false });
    expect(excluded.body.data.counts_in_project_total).toBe(false);
    const updated = await as(actor).put(`/budget-item-types/${created.body.data.id}`).send({ counts_in_project_total: false });
    expect(updated.status).toBe(200);
    expect(updated.body.data.counts_in_project_total).toBe(false);
    // Editar otra cosa no toca el flag.
    const renamed = await as(actor).put(`/budget-item-types/${created.body.data.id}`).send({ display_order: 3 });
    expect(renamed.body.data.counts_in_project_total).toBe(false);
  });

  it("sin permiso de escritura se rechaza, y con admin_granted pasa", async () => {
    const reader = await createActor({ permissions: ["budget_item_types_read"] });
    expect((await as(reader).post("/budget-item-types").send({ name: "X", unit_type: "hours" })).status).toBe(401);
    const admin = await createActor({ role: "admin" });
    expect((await as(admin).post("/budget-item-types").send({ name: `Rubro B ${Math.random()}`, unit_type: "hours" })).status).toBe(201);
  });
});
