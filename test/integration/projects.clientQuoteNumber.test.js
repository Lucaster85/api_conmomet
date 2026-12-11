"use strict";
// N° de cotización del cliente en Proyectos (FLOWS.md §87): GET /projects y GET /projects/:id suman
// `quote_request: { id, number, client_quote_number } | null` (la PC del presupuesto del proyecto), sin
// gatear por budgets_read. La búsqueda `q` encuentra además por QuoteRequest.client_quote_number y por
// Budget.client_budget_number (§79). Desde §91 `quote_request.files` trae el pliego de la PC.
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget } = require("../factories/budget");

let counter = 0;
const next = () => { counter += 1; return counter; };

async function projectFor(client, overrides = {}) {
  const n = next();
  return db.Project.create({ name: `Obra Test ${n}`, code: `P-TEST-${n}`, client_id: client.id, status: "active", ...overrides });
}

async function quoteRequestFor(creator, client, overrides = {}) {
  const n = next();
  return db.QuoteRequest.create({
    number: `PC-TEST-${n}`,
    title: `PC Test ${n}`,
    client_quote_number: `CQ-${n}`,
    client_id: client.id,
    due_date: "2030-01-01",
    created_by: creator.user.id,
    ...overrides,
  });
}

async function fixture(actor, { qrOverrides = {}, budgetOverrides = {} } = {}) {
  const client = await createClient();
  const project = await projectFor(client);
  const qr = await quoteRequestFor(actor, client, qrOverrides);
  const budget = await createBudget({
    clientId: client.id, createdBy: actor.user.id, status: "approved",
    project_id: project.id, quote_request_id: qr.id, ...budgetOverrides,
  });
  return { client, project, qr, budget };
}

async function fileFor(actor, qr, name) {
  return db.QuoteRequestFile.create({
    quote_request_id: qr.id,
    file_url: `https://bucket.test/quote-requests/${qr.id}/${name}`,
    file_key: `quote-requests/${qr.id}/${name}`,
    file_name: name,
    mime_type: name.endsWith(".pdf") ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    size_bytes: 1234,
    uploaded_by: actor.user.id,
  });
}

const search = (actor, q) => as(actor).get(`/projects?q=${encodeURIComponent(q)}`);
const ids = (res) => res.body.data.map((p) => p.id);

describe("GET /projects — búsqueda por N° de cotización / N° Pres. Cliente", () => {
  it("encuentra el proyecto por el N° de cotización del cliente de la PC", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { project } = await fixture(actor, { qrOverrides: { client_quote_number: "COT-998877" } });
    await fixture(actor);

    const res = await search(actor, "998877");

    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([project.id]);
  });

  it("encuentra el proyecto por el N° Pres. Cliente del presupuesto", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { project } = await fixture(actor, { budgetOverrides: { client_budget_number: "OC-4500-123" } });
    await fixture(actor);

    const res = await search(actor, "4500-123");

    expect(ids(res)).toEqual([project.id]);
  });

  it("encuentra por N° Pres. Cliente aunque el presupuesto no tenga PC", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const client = await createClient();
    const project = await projectFor(client);
    await createBudget({ clientId: client.id, createdBy: actor.user.id, project_id: project.id, client_budget_number: "SOLO-PRES-77" });

    const res = await search(actor, "SOLO-PRES-77");

    expect(ids(res)).toEqual([project.id]);
  });

  it("código y nombre se siguen buscando como siempre", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const client = await createClient();
    const byName = await projectFor(client, { name: "Galpón Zárate Norte" });
    const byCode = await projectFor(client, { code: "P-ZZ-4242" });

    expect(ids(await search(actor, "Zárate Norte"))).toEqual([byName.id]);
    expect(ids(await search(actor, "ZZ-4242"))).toEqual([byCode.id]);
  });

  it("un presupuesto borrado o una PC borrada no hacen matchear", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const a = await fixture(actor, { qrOverrides: { client_quote_number: "BORRADA-PC-1" } });
    await a.qr.destroy();
    const b = await fixture(actor, { budgetOverrides: { client_budget_number: "BORRADO-PRES-1" } });
    await b.budget.destroy();

    expect(ids(await search(actor, "BORRADA-PC-1"))).toEqual([]);
    expect(ids(await search(actor, "BORRADO-PRES-1"))).toEqual([]);
  });

  it("escapa el texto buscado (una comilla no rompe la consulta)", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    await fixture(actor);

    const res = await search(actor, "O'Brien");

    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([]);
  });
});

describe("GET /projects — quote_request en cada fila", () => {
  it("devuelve la PC del proyecto aunque el usuario no tenga budgets_read", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { project, qr } = await fixture(actor);
    const client = await createClient();
    const sinPc = await projectFor(client);

    const res = await as(actor).get("/projects");

    const row = res.body.data.find((p) => p.id === project.id);
    expect(row.quote_request).toEqual({ id: qr.id, number: qr.number, client_quote_number: qr.client_quote_number, files: [] });
    expect(row.budget).toBeNull();
    expect(res.body.data.find((p) => p.id === sinPc.id).quote_request).toBeNull();
  });

  it("con varios presupuestos toma la PC del más reciente no rechazado", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { client, project, qr } = await fixture(actor);
    const qrRechazada = await quoteRequestFor(actor, client);
    await createBudget({ clientId: client.id, createdBy: actor.user.id, status: "rejected", project_id: project.id, quote_request_id: qrRechazada.id });

    const res = await as(actor).get("/projects");

    expect(res.body.data.find((p) => p.id === project.id).quote_request.id).toBe(qr.id);
  });

  it("si todos están rechazados toma el más reciente", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { client, project } = await fixture(actor, { budgetOverrides: { status: "rejected" } });
    const qr2 = await quoteRequestFor(actor, client);
    await createBudget({ clientId: client.id, createdBy: actor.user.id, status: "rejected", project_id: project.id, quote_request_id: qr2.id });

    const res = await as(actor).get("/projects");

    expect(res.body.data.find((p) => p.id === project.id).quote_request.id).toBe(qr2.id);
  });
});

describe("GET /projects — N° Pres. Cliente en budget (columna Presupuesto, §98)", () => {
  it("con budgets_read cada fila trae el N° del cliente, o null si no lo tiene", async () => {
    const actor = await createActor({ permissions: ["projects_read", "budgets_read"] });
    const con = await fixture(actor, { budgetOverrides: { client_budget_number: "OC-777" } });
    const sin = await fixture(actor);

    const res = await as(actor).get("/projects");

    const row = (id) => res.body.data.find((p) => p.id === id);
    expect(row(con.project.id).budget).toEqual({
      id: con.budget.id, number: con.budget.number, status: "approved", client_budget_number: "OC-777",
    });
    expect(row(sin.project.id).budget.client_budget_number).toBeNull();
  });
});

describe("GET /projects/:id — quote_request en el detalle", () => {
  it("devuelve la PC sin budgets_read", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { project, qr } = await fixture(actor);

    const res = await as(actor).get(`/projects/${project.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.quote_request).toEqual({ id: qr.id, number: qr.number, client_quote_number: qr.client_quote_number, files: [] });
  });

  it("un proyecto sin PC devuelve null", async () => {
    const actor = await createActor({ permissions: ["projects_read", "budgets_read"] });
    const client = await createClient();
    const project = await projectFor(client);
    await createBudget({ clientId: client.id, createdBy: actor.user.id, project_id: project.id });

    const res = await as(actor).get(`/projects/${project.id}`);

    expect(res.body.data.quote_request).toBeNull();
  });

  it("un adicional devuelve null", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const client = await createClient();
    const additional = await projectFor(client, { is_additional: true });

    const res = await as(actor).get(`/projects/${additional.id}`);

    expect(res.body.data.quote_request).toBeNull();
  });
});

describe("quote_request.files — pliego de la PC (§91)", () => {
  it("el listado trae todos los archivos de la PC, en orden de carga", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { project, qr } = await fixture(actor);
    const pdf = await fileFor(actor, qr, "pliego.pdf");
    const xlsx = await fileFor(actor, qr, "computo.xlsx");

    const res = await as(actor).get("/projects");

    const row = res.body.data.find((p) => p.id === project.id);
    expect(row.quote_request.files).toEqual([
      { id: pdf.id, file_url: pdf.file_url, file_name: "pliego.pdf", mime_type: "application/pdf" },
      { id: xlsx.id, file_url: xlsx.file_url, file_name: "computo.xlsx", mime_type: xlsx.mime_type },
    ]);
  });

  it("el detalle trae los archivos sin budgets_read ni quote_requests_read", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { project, qr } = await fixture(actor);
    const pdf = await fileFor(actor, qr, "pliego.pdf");

    const res = await as(actor).get(`/projects/${project.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.quote_request.files.map((f) => f.id)).toEqual([pdf.id]);
  });

  it("un archivo borrado no aparece", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { project, qr } = await fixture(actor);
    const keep = await fileFor(actor, qr, "pliego.pdf");
    const gone = await fileFor(actor, qr, "viejo.pdf");
    await gone.destroy();

    const res = await as(actor).get(`/projects/${project.id}`);

    expect(res.body.data.quote_request.files.map((f) => f.id)).toEqual([keep.id]);
  });

  it("los archivos son los de la PC elegida, no los de una PC rechazada", async () => {
    const actor = await createActor({ permissions: ["projects_read"] });
    const { client, project, qr } = await fixture(actor);
    const own = await fileFor(actor, qr, "pliego.pdf");
    const qrRechazada = await quoteRequestFor(actor, client);
    await fileFor(actor, qrRechazada, "otro.pdf");
    await createBudget({ clientId: client.id, createdBy: actor.user.id, status: "rejected", project_id: project.id, quote_request_id: qrRechazada.id });

    const res = await as(actor).get("/projects");

    expect(res.body.data.find((p) => p.id === project.id).quote_request.files.map((f) => f.id)).toEqual([own.id]);
  });
});
