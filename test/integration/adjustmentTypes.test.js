"use strict";
// Catálogo configurable de tipos de actualización de precios (PLAN_ANTICIPO_ACTUALIZACION.md etapa 1, FLOWS.md §109).
const db = require("../../models");
const { createActor, as } = require("../helpers/auth");

const SETTINGS = ["system_settings_update"];

describe("GET /adjustment-types", () => {
  it("devuelve los tres tipos de sistema sembrados por la migración, en orden", async () => {
    const actor = await createActor({ permissions: [] });
    const res = await as(actor).get("/adjustment-types");
    expect(res.status).toBe(200);
    expect(res.body.data.map((t) => t.key)).toEqual(["ipc_indec", "uocra", "other"]);
    expect(res.body.data[0]).toMatchObject({ name: "IPC INDEC", active: true, is_system: true });
  });

  it("cualquier usuario autenticado lo lee; sin sesión, no", async () => {
    const actor = await createActor({ permissions: [] });
    expect((await as(actor).get("/adjustment-types")).status).toBe(200);
    const anonymous = await require("supertest")(require("../../app")).get("/adjustment-types");
    expect(anonymous.status).toBe(401);
  });

  it("por defecto solo los activos; con include_inactive también los desactivados", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    await as(actor).put(`/adjustment-types/${created.id}`).send({ active: false });

    const active = (await as(actor).get("/adjustment-types")).body.data.map((t) => t.key);
    const all = (await as(actor).get("/adjustment-types?include_inactive=1")).body.data.map((t) => t.key);
    expect(active).not.toContain("dolar");
    expect(all).toContain("dolar");
  });
});

describe("POST /adjustment-types", () => {
  it("crea el tipo con la clave generada desde el nombre, activo y que no es de sistema", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const res = await as(actor).post("/adjustment-types").send({ name: "Dólar BNA (venta)" });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ key: "dolar_bna_venta", name: "Dólar BNA (venta)", active: true, is_system: false, sort_order: 4 });
  });

  it("deja el orden que se pida", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const res = await as(actor).post("/adjustment-types").send({ name: "Dólar", sort_order: 0 });
    expect(res.body.data.sort_order).toBe(0);
    expect((await as(actor).get("/adjustment-types")).body.data[0].key).toBe("dolar");
  });

  it("si la clave generada choca, le agrega un sufijo", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    // "UOCRA!" genera la clave "uocra", que ya existe: el nombre es distinto, así que se admite.
    const res = await as(actor).post("/adjustment-types").send({ name: "UOCRA!" });
    expect(res.status).toBe(201);
    expect(res.body.data.key).toBe("uocra_2");
    const again = await as(actor).post("/adjustment-types").send({ name: "uocra?" });
    expect(again.body.data.key).toBe("uocra_3");
  });

  it("no admite dos tipos con el mismo nombre (sin distinguir mayúsculas ni tildes)", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    await as(actor).post("/adjustment-types").send({ name: "Dólar" });
    const res = await as(actor).post("/adjustment-types").send({ name: "dolar" });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Ya hay un tipo/);
  });

  it.each([
    ["sin nombre", { name: "  " }, /nombre es obligatorio/],
    ["con un nombre larguísimo", { name: "x".repeat(81) }, /hasta 80/],
    ["con un orden inválido", { name: "Dólar", sort_order: "abc" }, /orden/],
  ])("rechaza un alta %s", async (_label, body, message) => {
    const actor = await createActor({ permissions: SETTINGS });
    const res = await as(actor).post("/adjustment-types").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
  });

  it("deja rastro en la auditoría", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    const log = await db.AuditLog.findOne({ where: { entity_type: "AdjustmentType", entity_id: created.id, action: "create" } });
    expect(log).not.toBeNull();
    expect(log.performed_by).toBe(actor.user.id);
  });
});

describe("PUT /adjustment-types/:id", () => {
  it("edita el nombre y el orden, y la clave no cambia", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    const res = await as(actor).put(`/adjustment-types/${created.id}`).send({ name: "Dólar oficial", sort_order: 9 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ key: "dolar", name: "Dólar oficial", sort_order: 9 });
  });

  it("desactiva y vuelve a activar un tipo propio", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    expect((await as(actor).put(`/adjustment-types/${created.id}`).send({ active: false })).body.data.active).toBe(false);
    expect((await as(actor).put(`/adjustment-types/${created.id}`).send({ active: true })).body.data.active).toBe(true);
  });

  it("no desactiva uno del sistema, pero sí deja renombrarlo", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const ipc = await db.AdjustmentType.findOne({ where: { key: "ipc_indec" } });
    const blocked = await as(actor).put(`/adjustment-types/${ipc.id}`).send({ active: false });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/del sistema/);

    const renamed = await as(actor).put(`/adjustment-types/${ipc.id}`).send({ name: "IPC (INDEC)" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ key: "ipc_indec", name: "IPC (INDEC)" });
    await ipc.update({ name: "IPC INDEC" }); // los de sistema no se truncan entre tests
  });

  it("ignora un intento de cambiar la clave", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    const res = await as(actor).put(`/adjustment-types/${created.id}`).send({ key: "otra", name: "Dólar 2" });
    expect(res.body.data.key).toBe("dolar");
  });

  it("no admite renombrar con el nombre de otro tipo", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    expect((await as(actor).put(`/adjustment-types/${created.id}`).send({ name: "uocra" })).status).toBe(409);
  });

  it("404 si no existe", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    expect((await as(actor).put("/adjustment-types/999999").send({ name: "X" })).status).toBe(404);
  });

  it("audita cada campo que cambió", async () => {
    const actor = await createActor({ permissions: SETTINGS });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    await as(actor).put(`/adjustment-types/${created.id}`).send({ name: "Dólar oficial", active: false });
    const logs = await db.AuditLog.findAll({ where: { entity_type: "AdjustmentType", entity_id: created.id, action: "update" } });
    expect(logs.map((l) => l.field_changed).sort()).toEqual(["active", "name"]);
  });

  it("no hay DELETE: un tipo solo se desactiva", async () => {
    const actor = await createActor({ role: "admin" });
    const created = (await as(actor).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    const res = await as(actor).delete(`/adjustment-types/${created.id}`);
    expect([404, 405]).toContain(res.status);
    expect(await db.AdjustmentType.findByPk(created.id)).not.toBeNull();
  });
});

describe("permisos de escritura", () => {
  it("sin system_settings_update, el alta y la edición dan 401", async () => {
    const owner = await createActor({ permissions: SETTINGS });
    const created = (await as(owner).post("/adjustment-types").send({ name: "Dólar" })).body.data;
    const actor = await createActor({ permissions: ["invoices_read", "invoices_write", "invoices_update"] });
    expect((await as(actor).post("/adjustment-types").send({ name: "Otro más" })).status).toBe(401);
    expect((await as(actor).put(`/adjustment-types/${created.id}`).send({ name: "Cambiado" })).status).toBe(401);
  });

  it("con admin_granted (bypass) puede crear", async () => {
    const actor = await createActor({ role: "admin" });
    expect((await as(actor).post("/adjustment-types").send({ name: "Dólar" })).status).toBe(201);
  });
});
