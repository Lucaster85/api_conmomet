"use strict";
// Condiciones comerciales PROPUESTAS del presupuesto (anticipo y actualización) y descripción con formato
// (PLAN_ANTICIPO_ACTUALIZACION.md etapa 2, FLOWS.md §110).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget } = require("../factories/budget");

async function setup() {
  const admin = await createActor({ role: "admin" });
  const client = await createClient();
  const budget = await createBudget({ clientId: client.id, createdBy: admin.user.id });
  return { admin, client, budget };
}

const update = (actor, budget, body) => as(actor).put(`/budgets/${budget.id}`).send({ revision: budget.revision, ...body });
const newType = async (name = "Dólar") => {
  const admin = await createActor({ permissions: ["system_settings_update"] });
  const type = (await as(admin).post("/adjustment-types").send({ name })).body.data;
  return { admin, type };
};

describe("alta con condiciones comerciales", () => {
  it("guarda el anticipo y la actualización propuestos y devuelve el nombre del tipo", async () => {
    const { admin, client } = await setup();
    const res = await as(admin).post("/budgets").send({
      title: "Montaje", client_id: client.id, advance_percent: 40, allows_adjustment: true, adjustment_type: "ipc_indec", adjustment_notes: "Cada 3 meses",
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      advance_percent: 40, allows_adjustment: true, adjustment_type: "ipc_indec", adjustment_type_name: "IPC INDEC", adjustment_notes: "Cada 3 meses",
    });
  });

  it("sin nada cargado quedan como 'no definido' (null), no como cero ni como 'sin actualización'", async () => {
    const { admin, client } = await setup();
    const res = await as(admin).post("/budgets").send({ title: "Montaje", client_id: client.id });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ advance_percent: null, allows_adjustment: null, adjustment_type: null, adjustment_type_name: null, adjustment_notes: null });
  });

  it("un anticipo de 0 es 'sin anticipo' (definido) y se distingue de no definido", async () => {
    const { admin, client } = await setup();
    const res = await as(admin).post("/budgets").send({ title: "Montaje", client_id: client.id, advance_percent: 0, allows_adjustment: false });
    expect(res.body.data).toMatchObject({ advance_percent: 0, allows_adjustment: false, adjustment_type: null });
  });

  it("acepta un tipo agregado en Configuración General", async () => {
    const { admin, client } = await setup();
    const { type } = await newType();
    const res = await as(admin).post("/budgets").send({ title: "Montaje", client_id: client.id, allows_adjustment: true, adjustment_type: type.key });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ adjustment_type: "dolar", adjustment_type_name: "Dólar" });
  });
});

describe("edición y validaciones", () => {
  it("edita los campos, redondea el anticipo a 2 decimales y cuenta como cambio (sube la revisión)", async () => {
    const { admin, budget } = await setup();
    const res = await update(admin, budget, { advance_percent: "33,333", allows_adjustment: true, adjustment_type: "uocra" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ advance_percent: 33.33, allows_adjustment: true, adjustment_type: "uocra", adjustment_type_name: "UOCRA", revision: budget.revision + 1 });
  });

  it("un campo que no viene no se toca", async () => {
    const { admin, budget } = await setup();
    const first = (await update(admin, budget, { advance_percent: 40, allows_adjustment: true, adjustment_type: "uocra" })).body.data;
    const second = await update(admin, first, { title: "Otro título" });
    expect(second.body.data).toMatchObject({ advance_percent: 40, allows_adjustment: true, adjustment_type: "uocra" });
  });

  it("mandar null o vacío vuelve a 'no definido'", async () => {
    const { admin, budget } = await setup();
    const first = (await update(admin, budget, { advance_percent: 40, allows_adjustment: true, adjustment_type: "uocra" })).body.data;
    const res = await update(admin, first, { advance_percent: "", allows_adjustment: null });
    expect(res.body.data).toMatchObject({ advance_percent: null, allows_adjustment: null, adjustment_type: null, adjustment_notes: null });
  });

  it("'sin actualización' limpia el tipo y el detalle", async () => {
    const { admin, budget } = await setup();
    const first = (await update(admin, budget, { allows_adjustment: true, adjustment_type: "other", adjustment_notes: "Índice del cliente" })).body.data;
    const res = await update(admin, first, { allows_adjustment: false });
    expect(res.body.data).toMatchObject({ allows_adjustment: false, adjustment_type: null, adjustment_notes: null });
  });

  it.each([
    ["un anticipo mayor a 100", { advance_percent: 100.5 }, /entre 0 y 100/],
    ["un anticipo negativo", { advance_percent: -1 }, /entre 0 y 100/],
    ["un anticipo que no es un número", { advance_percent: "mucho" }, /entre 0 y 100/],
    ["una actualización con un valor raro", { allows_adjustment: "tal vez" }, /sin definir/],
    ["con actualización pero sin tipo", { allows_adjustment: true }, /Elegí el tipo/],
    ["un tipo que no existe", { allows_adjustment: true, adjustment_type: "inventado" }, /tipo de ajuste/],
  ])("rechaza con 400 %s", async (_label, body, message) => {
    const { admin, budget } = await setup();
    const res = await update(admin, budget, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect((await db.Budget.findByPk(budget.id)).revision).toBe(budget.revision);
  });

  it("un tipo desactivado no se admite en un alta ni al cambiar, pero se conserva el que ya tenía", async () => {
    const { admin, client, budget } = await setup();
    const { admin: settings, type } = await newType();
    const first = (await update(admin, budget, { allows_adjustment: true, adjustment_type: type.key })).body.data;
    await as(settings).put(`/adjustment-types/${type.id}`).send({ active: false });

    const created = await as(admin).post("/budgets").send({ title: "Otro", client_id: client.id, allows_adjustment: true, adjustment_type: type.key });
    expect(created.status).toBe(400);
    expect(created.body.error).toMatch(/desactivado/);

    const kept = await update(admin, first, { advance_percent: 30, allows_adjustment: true, adjustment_type: type.key });
    expect(kept.status).toBe(200);
    expect(kept.body.data).toMatchObject({ adjustment_type: "dolar", adjustment_type_name: "Dólar", advance_percent: 30 });
  });

  it("no se edita fuera de borrador", async () => {
    const admin = await createActor({ role: "admin" });
    const client = await createClient();
    const budget = await createBudget({ clientId: client.id, createdBy: admin.user.id, status: "sent" });
    const res = await update(admin, budget, { advance_percent: 10 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/borrador/);
  });
});

describe("descripción con formato", () => {
  it("se guarda saneada: sin <script>, onclick ni style, con el formato permitido", async () => {
    const { admin, budget } = await setup();
    const res = await update(admin, budget, { description: '<h3>Alcance</h3><p onclick="x()">Montaje <strong style="color:red">completo</strong><script>alert(1)</script></p><ul><li><p>Uno</p></li></ul>' });
    expect(res.status).toBe(200);
    expect(res.body.data.description).toBe("<h3>Alcance</h3><p>Montaje <strong>completo</strong></p><ul><li><p>Uno</p></li></ul>");
  });

  it("un editor vacío (<p></p>) o un string vacío borran la descripción", async () => {
    const { admin, budget } = await setup();
    const first = (await update(admin, budget, { description: "<p>Algo</p>" })).body.data;
    const res = await update(admin, first, { description: "<p></p>" });
    expect(res.body.data.description).toBeNull();
  });

  it("en el alta también se sanea", async () => {
    const { admin, client } = await setup();
    const res = await as(admin).post("/budgets").send({ title: "Montaje", client_id: client.id, description: "<p>ok</p><script>x</script>" });
    expect(res.body.data.description).toBe("<p>ok</p>");
  });

  it("un presupuesto viejo con texto plano sigue igual al devolverlo", async () => {
    const { admin, client } = await setup();
    const old = await createBudget({ clientId: client.id, createdBy: admin.user.id, description: "Texto de antes\nsegunda línea" });
    const res = await as(admin).get(`/budgets/${old.id}`);
    expect(res.body.data.description).toBe("Texto de antes\nsegunda línea");
  });
});

describe("duplicar", () => {
  it("copia el anticipo, la actualización, el detalle y la descripción", async () => {
    const { admin, budget } = await setup();
    await update(admin, budget, { advance_percent: 40, allows_adjustment: true, adjustment_type: "other", adjustment_notes: "Índice del cliente", description: "<p>Hola</p>" });
    const res = await as(admin).post(`/budgets/${budget.id}/duplicate`).send({});
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      advance_percent: 40, allows_adjustment: true, adjustment_type: "other", adjustment_type_name: "Otro", adjustment_notes: "Índice del cliente", description: "<p>Hola</p>", status: "draft",
    });
  });
});

describe("historial", () => {
  const fieldChanges = async (actor, id) => {
    const res = await as(actor).get(`/budgets/${id}/history`);
    return res.body.data.filter((e) => e.field_changed === "fields").flatMap((e) => e.context.changes);
  };

  it("deja los cambios de anticipo y actualización con su antes y después", async () => {
    const { admin, budget } = await setup();
    const first = (await update(admin, budget, { advance_percent: 40, allows_adjustment: true, adjustment_type: "ipc_indec" })).body.data;
    await update(admin, first, { advance_percent: 30, adjustment_type: "uocra" });

    const changes = await fieldChanges(admin, budget.id);
    expect(changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "advance_percent", before: null, after: 40 }),
      expect.objectContaining({ field: "advance_percent", before: 40, after: 30 }),
      expect.objectContaining({ field: "adjustment_type", before: "ipc_indec", after: "uocra" }),
    ]));
  });

  it("guardar de nuevo sin cambiar el anticipo no deja un cambio falso (40.00 vs 40)", async () => {
    const { admin, budget } = await setup();
    const first = (await update(admin, budget, { advance_percent: 40 })).body.data;
    await update(admin, first, { advance_percent: 40, title: "Otro título" });
    const changes = await fieldChanges(admin, budget.id);
    expect(changes.filter((c) => c.field === "advance_percent")).toHaveLength(1);
  });

  it("la descripción se compara y se guarda como texto plano: un cambio solo de formato no es un cambio", async () => {
    const { admin, client } = await setup();
    const old = await createBudget({ clientId: client.id, createdBy: admin.user.id, description: "Hola\nmundo" });
    const same = await update(admin, old, { description: "<p>Hola</p><p>mundo</p>" });
    expect(same.status).toBe(200);
    expect(await fieldChanges(admin, old.id)).toEqual([]);

    await update(admin, same.body.data, { description: "<p>Hola</p><ul><li><p>mundo</p></li></ul>" });
    const changes = await fieldChanges(admin, old.id);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ field: "description", before: "Hola\nmundo", after: "Hola\n• mundo" });
  });
});

describe("adicionales: la descripción viaja como texto plano", () => {
  async function additional(actor) {
    const client = await createClient();
    const project = await db.Project.create({ name: "Adicional", code: `A-TEST-${Math.floor(Math.random() * 1e8)}`, client_id: client.id, is_additional: true, status: "active", start_date: "2026-11-01" });
    const budget = await createBudget({ clientId: client.id, createdBy: actor.user.id, project_id: project.id });
    return { project, budget };
  }

  it("al guardar el presupuesto, el proyecto recibe el texto sin formato", async () => {
    const { admin } = await setup();
    const { project, budget } = await additional(admin);
    const res = await update(admin, budget, { description: "<h3>Alcance</h3><p>Montaje</p><ul><li><p>Uno</p></li><li><p>Dos</p></li></ul>" });
    expect(res.status).toBe(200);
    expect((await db.Project.findByPk(project.id)).description).toBe("Alcance\nMontaje\n• Uno\n• Dos");
    // El presupuesto conserva su formato.
    expect(res.body.data.description).toContain("<ul>");
  });

  it("al editar el adicional, el presupuesto en borrador recibe el texto envuelto en párrafos (y escapado)", async () => {
    const { admin } = await setup();
    const { project, budget } = await additional(admin);
    const res = await as(admin).put(`/additionals/${project.id}`).send({ description: "Primera línea\nSegunda <b>línea</b>" });
    expect(res.status).toBe(200);
    expect((await db.Budget.findByPk(budget.id)).description).toBe("<p>Primera línea</p><p>Segunda &lt;b&gt;línea&lt;/b&gt;</p>");
  });
});
