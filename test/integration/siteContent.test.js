"use strict";
// Contenido editable del sitio público (ver FLOWS.md §86 y §90): textos de bloques, servicios, clientes y enlaces.
// GET /public/site es público y de solo lectura; el ABM vive bajo /system-settings/site y lo gobierna
// system_settings_update (sin permiso nuevo).
// El bucket se mockea: publicImageUrl devuelve la referencia con una marca, para ver que pasó por ahí.
jest.mock("../../helpers/r2Storage", () => ({
  ...jest.requireActual("../../helpers/r2Storage"),
  publicImageUrl: jest.fn(async (ref) => (ref ? `${ref}?resuelta` : null)),
  uploadSiteImage: jest.fn(async (_file, folder) => `https://m.example.com/site/${folder}/nueva.jpg`),
  deleteSiteImage: jest.fn(async () => {}),
}));

const db = require("../../models");
const { uploadSiteImage, deleteSiteImage } = require("../../helpers/r2Storage");

const JPG = { filename: "foto.jpg", contentType: "image/jpeg" };
const { createActor, as, request, app } = require("../helpers/auth");

const ADMIN = ["system_settings_update"];

const service = (title, extra = {}) => db.SiteService.create({ title, icon: "crane", bullets: [], ...extra });
const { createClient } = require("../factories/budget");

// Cliente real del módulo Clientes y, si se pasa `web`, su ficha web.
const client = async (razonSocial, web) => {
  const c = await createClient({ razonSocial });
  if (web) await db.SiteClient.create({ client_id: c.id, ...web });
  return c;
};
const link = (label, extra = {}) =>
  db.SiteLink.create({ group: "contact", kind: "email", label, value: "a@b.com", icon: "mail", ...extra });

describe("GET /public/site", () => {
  it("responde sin token con las cuatro listas vacías si nunca se tocó nada", async () => {
    const res = await request(app).get("/public/site");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      blocks: [],
      services: [],
      clients: [],
      links: [],
      touched: { services: false, contact_links: false, quick_links: false },
      hero_images: [],
      works: [],
    });
  });

  it("devuelve las obras: solo los slider activos, en orden y con la URL resuelta", async () => {
    await db.Media.create({ type: "slider", title: "Segunda", description: "Silo", url: "https://m.example.com/site/works/b.jpg", order: 2 });
    await db.Media.create({ type: "slider", url: "https://m.example.com/site/works/a.jpg", order: 1 });
    await db.Media.create({ type: "slider", title: "Oculta", url: "https://m.example.com/site/works/c.jpg", order: 0, is_active: false });
    await db.Media.create({ type: "banner", title: "Portada", url: "https://m.example.com/site/hero/d.jpg", order: 0 });

    const res = await request(app).get("/public/site");

    expect(res.body.data.works).toEqual([
      { title: "", description: "", image: "https://m.example.com/site/works/a.jpg?resuelta" },
      { title: "Segunda", description: "Silo", image: "https://m.example.com/site/works/b.jpg?resuelta" },
    ]);
  });

  it("devuelve las imágenes de la portada: solo los banner activos, en orden y con la URL resuelta", async () => {
    await db.Media.create({ type: "banner", title: "Segunda", url: "https://m.example.com/site/hero/b.jpg", order: 2 });
    await db.Media.create({ type: "banner", title: "Primera", url: "https://m.example.com/site/hero/a.jpg", order: 1 });
    await db.Media.create({ type: "banner", title: "Oculta", url: "https://m.example.com/site/hero/c.jpg", order: 0, is_active: false });
    await db.Media.create({ type: "slider", title: "Obra", url: "https://m.example.com/site/works/d.jpg", order: 0 });

    const res = await request(app).get("/public/site");

    expect(res.body.data.hero_images).toEqual([
      { url: "https://m.example.com/site/hero/a.jpg?resuelta", alt: "Primera" },
      { url: "https://m.example.com/site/hero/b.jpg?resuelta", alt: "Segunda" },
    ]);
  });

  it("marca como tocadas las listas que alguna vez tuvieron filas, aunque estén todas desactivadas", async () => {
    await service("Apagado", { is_active: false });
    await link("Mail", { group: "quick", is_active: false });

    const res = await request(app).get("/public/site");

    expect(res.body.data.services).toEqual([]);
    expect(res.body.data.touched).toEqual({ services: true, contact_links: false, quick_links: true });
  });

  it("no devuelve servicios, clientes ni enlaces inactivos, y respeta el orden", async () => {
    await service("Segundo", { display_order: 2 });
    await service("Primero", { display_order: 1 });
    await service("Apagado", { is_active: false });
    await client("Oculto S.A.", { is_active: false });
    await link("Viejo", { is_active: false });

    const res = await request(app).get("/public/site");

    expect(res.body.data.services.map((s) => s.title)).toEqual(["Primero", "Segundo"]);
    expect(res.body.data.clients).toEqual([]);
    expect(res.body.data.links).toEqual([]);
  });

  it("devuelve los bloques ocultos con is_visible=false para que el sitio los saque del menú", async () => {
    await db.SiteBlockText.create({ block_type: "clients", content: {}, is_visible: false });
    await db.SiteBlockText.create({ block_type: "about", content: { title: "Quiénes" } });

    const res = await request(app).get("/public/site");

    expect(res.body.data.blocks).toEqual([
      { block_type: "about", content: { title: "Quiénes" }, is_visible: true },
      { block_type: "clients", content: {}, is_visible: false },
    ]);
  });

  it("cada servicio trae su imagen de fondo resuelta, o null", async () => {
    await service("Con imagen", { image_url: "https://m.example.com/site/services/a.jpg", display_order: 0 });
    await service("Sin imagen", { display_order: 1 });

    const res = await request(app).get("/public/site");

    expect(res.body.data.services.map((s) => s.image)).toEqual(["https://m.example.com/site/services/a.jpg?resuelta", null]);
    expect(res.body.data.services[0]).not.toHaveProperty("image_url");
  });

  it("no expone timestamps ni borrados lógicos", async () => {
    const s = await service("Borrado");
    await s.destroy();
    await service("Vivo");

    const res = await request(app).get("/public/site");

    expect(res.body.data.services).toHaveLength(1);
    expect(Object.keys(res.body.data.services[0]).sort()).toEqual(
      ["bullets", "display_order", "icon", "id", "image", "is_active", "text", "title"]
    );
  });
});

// Los mismos tres casos de permisos en todos los endpoints privados: con el permiso exacto, sin él y con
// admin_granted. El body de cada uno es válido para que un 400 no tape el resultado del permiso.
describe("permisos del ABM del sitio", () => {
  const cases = [
    ["GET", "/system-settings/site", undefined],
    ["PUT", "/system-settings/site/blocks/about", { content: { title: "X" } }],
    ["POST", "/system-settings/site/services", { title: "S", icon: "crane" }],
    ["PUT", "/system-settings/site/services/reorder", { orderedIds: [1] }],
    ["GET", "/system-settings/site/clients", undefined],
    ["PUT", "/system-settings/site/clients/reorder", { orderedIds: [1] }],
    ["POST", "/system-settings/site/links", { group: "contact", kind: "email", label: "Mail", value: "a@b.com", icon: "mail" }],
    ["PUT", "/system-settings/site/links/reorder", { orderedIds: [1] }],
  ];

  // Los endpoints de imagen de un servicio necesitan un servicio existente y un multipart.
  it.each([
    ["POST", "con system_settings_update", { permissions: ADMIN }, 200],
    ["POST", "sin el permiso", { permissions: ["users_read"] }, 401],
    ["POST", "con admin_granted", { role: "admin" }, 200],
    ["DELETE", "con system_settings_update", { permissions: ADMIN }, 200],
    ["DELETE", "sin el permiso", { permissions: ["users_read"] }, 401],
    ["DELETE", "con admin_granted", { role: "admin" }, 200],
  ])("%s /system-settings/site/services/:id/image %s → %i", async (method, _label, actorSpec, status) => {
    const actor = await createActor(actorSpec);
    const s = await service("Con imagen");
    const url = `/system-settings/site/services/${s.id}/image`;
    const res =
      method === "POST" ? await as(actor).post(url).attach("file", Buffer.from("x"), JPG) : await as(actor).delete(url);
    expect(res.status).toBe(status);
  });

  // Los de un cliente puntual necesitan un cliente real.
  it.each([
    ["PUT", "", { permissions: ADMIN }, 200],
    ["PUT", "", { permissions: ["users_read"] }, 401],
    ["PUT", "", { role: "admin" }, 200],
    ["POST", "/logo", { permissions: ADMIN }, 200],
    ["POST", "/logo", { permissions: ["users_read"] }, 401],
    ["POST", "/logo", { role: "admin" }, 200],
    ["DELETE", "/logo", { permissions: ADMIN }, 200],
    ["DELETE", "/logo", { permissions: ["users_read"] }, 401],
    ["DELETE", "/logo", { role: "admin" }, 200],
  ])("%s /system-settings/site/clients/:clientId%s con %j → %i", async (method, suffix, actorSpec, status) => {
    const actor = await createActor(actorSpec);
    const c = await client("Bunge Argentina S.A.");
    const url = `/system-settings/site/clients/${c.id}${suffix}`;
    let req = as(actor)[method.toLowerCase()](url);
    if (method === "PUT") req = req.send({ is_visible: true });
    if (method === "POST") req = req.attach("file", Buffer.from("x"), { filename: "logo.png", contentType: "image/png" });
    expect((await req).status).toBe(status);
  });

  it.each(cases)("%s %s: pasa con system_settings_update", async (method, url, body) => {
    const actor = await createActor({ permissions: ADMIN });
    const res = await as(actor)[method.toLowerCase()](url).send(body);
    expect(res.status).toBeLessThan(300);
  });

  it.each(cases)("%s %s: devuelve 401 sin el permiso", async (method, url, body) => {
    const actor = await createActor({ permissions: ["users_read"] });
    const res = await as(actor)[method.toLowerCase()](url).send(body);
    expect(res.status).toBe(401);
  });

  it.each(cases)("%s %s: deja pasar a admin_granted", async (method, url, body) => {
    const admin = await createActor({ role: "admin" });
    const res = await as(admin)[method.toLowerCase()](url).send(body);
    expect(res.status).toBeLessThan(300);
  });

  it("devuelve 401 sin token ni siquiera en el GET", async () => {
    expect((await request(app).get("/system-settings/site")).status).toBe(401);
  });

  it("DELETE de cada lista exige el permiso", async () => {
    const without = await createActor({ permissions: ["users_read"] });
    const allowed = await createActor({ permissions: ADMIN });
    const s = await service("A borrar");

    expect((await as(without).delete(`/system-settings/site/services/${s.id}`)).status).toBe(401);
    expect((await as(allowed).delete(`/system-settings/site/services/${s.id}`)).status).toBe(200);
  });
});

describe("GET /system-settings/site", () => {
  it("incluye lo inactivo, a diferencia de la lectura pública", async () => {
    const actor = await createActor({ permissions: ADMIN });
    await service("Activo");
    await service("Inactivo", { is_active: false });

    const res = await as(actor).get("/system-settings/site");

    expect(res.body.data.services.map((s) => [s.title, s.is_active])).toEqual([["Activo", true], ["Inactivo", false]]);
  });
});

describe("PUT /system-settings/site/blocks/:type", () => {
  it("crea el texto del bloque y se lee en la ruta pública", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const res = await as(actor)
      .put("/system-settings/site/blocks/hero")
      .send({ content: { subtitle: "Nuevo subtítulo", primaryCta: "Escribinos" } });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ block_type: "hero", content: { subtitle: "Nuevo subtítulo", primaryCta: "Escribinos" }, is_visible: true });
    const pub = await request(app).get("/public/site");
    expect(pub.body.data.blocks[0].content.subtitle).toBe("Nuevo subtítulo");
  });

  it("descarta campos que no son del bloque y los textos vacíos (vuelven al manifiesto)", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const res = await as(actor)
      .put("/system-settings/site/blocks/works")
      .send({ content: { title: "  Obras  ", empty: "   ", image: "hack.jpg", paragraphs: ["x"] } });

    expect(res.body.data.content).toEqual({ title: "Obras" });
  });

  it("reemplaza el contenido anterior entero y conserva una sola fila por bloque", async () => {
    const actor = await createActor({ permissions: ADMIN });
    await as(actor).put("/system-settings/site/blocks/about").send({ content: { title: "Uno", banner: "Banner" } });

    await as(actor).put("/system-settings/site/blocks/about").send({ content: { title: "Dos" } });

    const rows = await db.SiteBlockText.findAll({ where: { block_type: "about" } });
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toEqual({ title: "Dos" });
  });

  it("acepta solo cambiar is_visible sin tocar el contenido", async () => {
    const actor = await createActor({ permissions: ADMIN });
    await as(actor).put("/system-settings/site/blocks/clients").send({ content: { title: "Clientes" } });

    const res = await as(actor).put("/system-settings/site/blocks/clients").send({ is_visible: false });

    expect(res.body.data).toEqual({ block_type: "clients", content: { title: "Clientes" }, is_visible: false });
  });

  it("guarda la lista de párrafos del bloque 'about' sin elementos vacíos", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const res = await as(actor).put("/system-settings/site/blocks/about").send({ content: { paragraphs: ["Uno", " ", "Dos"] } });

    expect(res.body.data.content.paragraphs).toEqual(["Uno", "Dos"]);
  });

  it("rechaza un tipo de bloque desconocido, contenido que no es objeto y textos demasiado largos", async () => {
    const actor = await createActor({ permissions: ADMIN });

    expect((await as(actor).put("/system-settings/site/blocks/popup").send({ content: {} })).status).toBe(400);
    expect((await as(actor).put("/system-settings/site/blocks/hero").send({ content: "texto" })).status).toBe(400);
    expect((await as(actor).put("/system-settings/site/blocks/hero").send({ content: { subtitle: 42 } })).status).toBe(400);
    expect((await as(actor).put("/system-settings/site/blocks/hero").send({ content: { subtitle: "x".repeat(1001) } })).status).toBe(400);
    expect((await as(actor).put("/system-settings/site/blocks/hero").send({ is_visible: "si" })).status).toBe(400);
  });
});

describe("servicios", () => {
  it("crea un servicio al final de la lista, con sus puntos limpios", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const first = await as(actor).post("/system-settings/site/services").send({ title: "Grúas", icon: "crane", bullets: ["8 tn", " ", "20 tn"] });
    const second = await as(actor).post("/system-settings/site/services").send({ title: "Soldadura", icon: "weld", text: "De precisión" });

    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({ title: "Grúas", bullets: ["8 tn", "20 tn"], display_order: 0, is_active: true });
    expect(second.body.data).toMatchObject({ text: "De precisión", display_order: 1 });
  });

  it("rechaza un servicio sin título o con un ícono que no existe", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const noTitle = await as(actor).post("/system-settings/site/services").send({ icon: "crane" });
    const badIcon = await as(actor).post("/system-settings/site/services").send({ title: "X", icon: "../../etc" });

    expect(noTitle.status).toBe(400);
    expect(noTitle.body.error).toMatch(/título/);
    expect(badIcon.status).toBe(400);
    expect(badIcon.body.error).toMatch(/ícono/);
  });

  it("edita, desactiva y elimina", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const s = await service("Viejo");

    const edited = await as(actor).put(`/system-settings/site/services/${s.id}`).send({ title: "Nuevo", is_active: false });
    expect(edited.body.data).toMatchObject({ title: "Nuevo", is_active: false, icon: "crane" });

    expect((await as(actor).delete(`/system-settings/site/services/${s.id}`)).status).toBe(200);
    expect(await db.SiteService.count()).toBe(0);
    expect((await as(actor).put(`/system-settings/site/services/${s.id}`).send({ title: "X" })).status).toBe(404);
  });

  it("reordena escribiendo el índice del array (y /reorder no se confunde con :id)", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const a = await service("A", { display_order: 0 });
    const b = await service("B", { display_order: 1 });
    const c = await service("C", { display_order: 2 });

    const res = await as(actor).put("/system-settings/site/services/reorder").send({ orderedIds: [c.id, a.id, b.id] });

    expect(res.status).toBe(200);
    const list = await as(actor).get("/system-settings/site");
    expect(list.body.data.services.map((s) => s.title)).toEqual(["C", "A", "B"]);
  });

  it("rechaza un reorden vacío o con ids que no son enteros", async () => {
    const actor = await createActor({ permissions: ADMIN });

    expect((await as(actor).put("/system-settings/site/services/reorder").send({ orderedIds: [] })).status).toBe(400);
    expect((await as(actor).put("/system-settings/site/services/reorder").send({ orderedIds: ["1; DROP"] })).status).toBe(400);
  });
});

describe("imagen de fondo de un servicio", () => {
  beforeEach(() => jest.clearAllMocks());

  it("sube la imagen al bucket del sitio, en services, y la devuelve resuelta", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const s = await service("Grúas");

    const res = await as(actor).post(`/system-settings/site/services/${s.id}/image`).attach("file", Buffer.from("x"), JPG);

    expect(res.status).toBe(200);
    expect(uploadSiteImage).toHaveBeenCalledWith(expect.objectContaining({ mimetype: "image/jpeg" }), "services");
    expect(res.body.data.image).toBe("https://m.example.com/site/services/nueva.jpg?resuelta");
    expect((await s.reload()).image_url).toBe("https://m.example.com/site/services/nueva.jpg");
    expect(deleteSiteImage).not.toHaveBeenCalled();
  });

  it("al reemplazarla borra la anterior", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const s = await service("Grúas", { image_url: "https://m.example.com/site/services/vieja.jpg" });

    await as(actor).post(`/system-settings/site/services/${s.id}/image`).attach("file", Buffer.from("x"), JPG);

    expect(deleteSiteImage).toHaveBeenCalledWith("https://m.example.com/site/services/vieja.jpg");
    expect((await s.reload()).image_url).toBe("https://m.example.com/site/services/nueva.jpg");
  });

  it("quitarla deja el servicio sin imagen y borra el archivo", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const s = await service("Grúas", { image_url: "https://m.example.com/site/services/vieja.jpg" });

    const res = await as(actor).delete(`/system-settings/site/services/${s.id}/image`);

    expect(res.status).toBe(200);
    expect(res.body.data.image).toBeNull();
    expect((await s.reload()).image_url).toBeNull();
    expect(deleteSiteImage).toHaveBeenCalledWith("https://m.example.com/site/services/vieja.jpg");
  });

  it("rechaza un tipo inválido o una imagen de más de 8 MB con 400", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const s = await service("Grúas");
    const url = `/system-settings/site/services/${s.id}/image`;

    const svg = await as(actor).post(url).attach("file", Buffer.from("<svg/>"), { filename: "a.svg", contentType: "image/svg+xml" });
    const big = await as(actor).post(url).attach("file", Buffer.alloc(8 * 1024 * 1024 + 1), JPG);
    const none = await as(actor).post(url);

    expect(svg.status).toBe(400);
    expect(big.status).toBe(400);
    expect(none.status).toBe(400);
    expect(uploadSiteImage).not.toHaveBeenCalled();
  });

  it("responde 404 si el servicio no existe", async () => {
    const actor = await createActor({ permissions: ADMIN });

    expect((await as(actor).post("/system-settings/site/services/999/image").attach("file", Buffer.from("x"), JPG)).status).toBe(404);
    expect((await as(actor).delete("/system-settings/site/services/999/image")).status).toBe(404);
  });

  it("al eliminar el servicio se borra su imagen", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const s = await service("Grúas", { image_url: "https://m.example.com/site/services/vieja.jpg" });

    await as(actor).delete(`/system-settings/site/services/${s.id}`);

    expect(deleteSiteImage).toHaveBeenCalledWith("https://m.example.com/site/services/vieja.jpg");
  });
});

describe("clientes (listado real)", () => {
  beforeEach(() => jest.clearAllMocks());
  const PNG = { filename: "logo.png", contentType: "image/png" };

  it("el listado trae todos los clientes reales, los nuevos ocultos, y no los borrados", async () => {
    const actor = await createActor({ permissions: ADMIN });
    await client("Renova S.A.");
    await client("Bunge Argentina S.A.", { is_active: true, display_name: "Bunge" });
    const borrado = await client("Borrado SRL");
    await borrado.destroy();

    const res = await as(actor).get("/system-settings/site/clients");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      expect.objectContaining({ razonSocial: "Bunge Argentina S.A.", display_name: "Bunge", is_visible: true, initials: "BU", logo: null }),
      expect.objectContaining({ razonSocial: "Renova S.A.", display_name: "", is_visible: false, display_order: null, initials: "RE" }),
    ]);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(
      ["display_name", "display_order", "id", "initials", "is_active", "is_visible", "logo", "razonSocial"]
    );
  });

  it("filtra por razón social o nombre para la web, y solo visibles", async () => {
    const actor = await createActor({ permissions: ADMIN });
    await client("Bunge Argentina S.A.", { is_active: true });
    await client("Renova S.A.", { display_name: "Grupo Renova" });
    await client("Otro SRL");

    const byName = await as(actor).get("/system-settings/site/clients?search=renova");
    const byWebName = await as(actor).get("/system-settings/site/clients?search=grupo");
    const visible = await as(actor).get("/system-settings/site/clients?only_visible=true");
    const withPercent = await as(actor).get("/system-settings/site/clients?search=%25");

    expect(byName.body.data.map((c) => c.razonSocial)).toEqual(["Renova S.A."]);
    expect(byWebName.body.data.map((c) => c.razonSocial)).toEqual(["Renova S.A."]);
    expect(visible.body.data.map((c) => c.razonSocial)).toEqual(["Bunge Argentina S.A."]);
    expect(withPercent.body.data).toEqual([]);
  });

  it("PUT crea la ficha la primera vez y la manda al final de los visibles", async () => {
    const actor = await createActor({ permissions: ADMIN });
    await client("Alfa SA", { is_active: true, display_order: 4 });
    const b = await client("Beta SA");

    const res = await as(actor).put(`/system-settings/site/clients/${b.id}`).send({ is_visible: true, display_name: "  Beta  " });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: b.id, is_visible: true, display_name: "Beta", display_order: 5 });
    expect(await db.SiteClient.count()).toBe(2);
  });

  it("vaciar el nombre para la web vuelve a la razón social", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const c = await client("Bunge Argentina S.A.", { display_name: "Bunge", is_active: true });

    await as(actor).put(`/system-settings/site/clients/${c.id}`).send({ display_name: "" });
    const pub = await request(app).get("/public/site");

    expect(pub.body.data.clients).toEqual([{ name: "Bunge Argentina S.A.", initials: "BA", logo: null }]);
  });

  it("valida el body y responde 404 con un cliente que no existe o está borrado", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const c = await client("Bunge");
    const borrado = await client("Borrado");
    await borrado.destroy();

    expect((await as(actor).put(`/system-settings/site/clients/${c.id}`).send({ is_visible: "si" })).status).toBe(400);
    expect((await as(actor).put(`/system-settings/site/clients/${c.id}`).send({ display_name: "x".repeat(101) })).status).toBe(400);
    expect((await as(actor).put("/system-settings/site/clients/999").send({ is_visible: true })).status).toBe(404);
    expect((await as(actor).put(`/system-settings/site/clients/${borrado.id}`).send({ is_visible: true })).status).toBe(404);
  });

  it("el público solo devuelve los visibles, en orden, con el nombre y las iniciales; sin los borrados", async () => {
    await client("Renova S.A.", { is_active: true, display_order: 2 });
    await client("Bunge Argentina S.A.", { is_active: true, display_order: 1, logo_url: "https://m.example.com/site/clients/b.png" });
    await client("Oculto SRL", { is_active: false });
    await client("Sin ficha SA");
    const borrado = await client("Borrado SA", { is_active: true, display_order: 0 });
    await borrado.destroy();

    const res = await request(app).get("/public/site");

    expect(res.body.data.clients).toEqual([
      { name: "Bunge Argentina S.A.", initials: "BA", logo: "https://m.example.com/site/clients/b.png?resuelta" },
      { name: "Renova S.A.", initials: "RE", logo: null },
    ]);
  });

  it("un cliente inactivo en el módulo sigue en la web si está visible", async () => {
    await client("Viejo Cliente SA", { is_active: true }).then((c) => c.update({ is_active: false }));

    const res = await request(app).get("/public/site");

    expect(res.body.data.clients.map((c) => c.name)).toEqual(["Viejo Cliente SA"]);
  });

  it("reordena solo los visibles, por id de cliente", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const a = await client("A SA", { is_active: true, display_order: 0 });
    const b = await client("B SA", { is_active: true, display_order: 1 });
    const h = await client("H SA", { is_active: false, display_order: 7 });

    const res = await as(actor).put("/system-settings/site/clients/reorder").send({ orderedIds: [b.id, a.id, h.id] });

    expect(res.status).toBe(200);
    const pub = await request(app).get("/public/site");
    expect(pub.body.data.clients.map((c) => c.name)).toEqual(["B SA", "A SA"]);
    expect((await db.SiteClient.findOne({ where: { client_id: h.id } })).display_order).toBe(7);
    expect((await as(actor).put("/system-settings/site/clients/reorder").send({ orderedIds: [] })).status).toBe(400);
  });

  it("sube el logo (crea la ficha oculta si no tenía), lo reemplaza y lo quita", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const c = await client("Bunge");
    const url = `/system-settings/site/clients/${c.id}/logo`;

    const first = await as(actor).post(url).attach("file", Buffer.from("x"), PNG);
    expect(first.status).toBe(200);
    expect(uploadSiteImage).toHaveBeenCalledWith(expect.objectContaining({ mimetype: "image/png" }), "clients");
    expect(first.body.data).toMatchObject({ logo: "https://m.example.com/site/clients/nueva.jpg?resuelta", is_visible: false });

    await db.SiteClient.update({ logo_url: "https://m.example.com/site/clients/vieja.png" }, { where: { client_id: c.id } });
    await as(actor).post(url).attach("file", Buffer.from("x"), PNG);
    expect(deleteSiteImage).toHaveBeenCalledWith("https://m.example.com/site/clients/vieja.png");

    const removed = await as(actor).delete(url);
    expect(removed.body.data.logo).toBeNull();
    expect(deleteSiteImage).toHaveBeenLastCalledWith("https://m.example.com/site/clients/nueva.jpg");
  });

  it("rechaza un logo SVG o de más de 2 MB, y responde 404 sin cliente", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const c = await client("Bunge");
    const url = `/system-settings/site/clients/${c.id}/logo`;

    const svg = await as(actor).post(url).attach("file", Buffer.from("<svg/>"), { filename: "a.svg", contentType: "image/svg+xml" });
    const big = await as(actor).post(url).attach("file", Buffer.alloc(2 * 1024 * 1024 + 1), PNG);
    const missing = await as(actor).post("/system-settings/site/clients/999/logo").attach("file", Buffer.from("x"), PNG);

    expect(svg.status).toBe(400);
    expect(big.status).toBe(400);
    expect(big.body.error).toMatch(/2 MB/);
    expect(missing.status).toBe(404);
    expect(uploadSiteImage).not.toHaveBeenCalled();
  });

  it("ya no hay alta ni baja manual de clientes desde el sitio", async () => {
    const actor = await createActor({ permissions: ADMIN });

    expect((await as(actor).post("/system-settings/site/clients").send({ name: "X" })).status).toBe(404);
  });
});

describe("enlaces", () => {
  const post = (actor, body) => as(actor).post("/system-settings/site/links").send(body);
  const base = { group: "contact", icon: "phone" };

  it("guarda el teléfono solo con dígitos aunque se escriba con espacios y paréntesis", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const res = await post(actor, { ...base, kind: "phone", label: "Cotizaciones", value: "+54 (2262) 67-9570" });

    expect(res.status).toBe(201);
    expect(res.body.data.value).toBe("+542262679570");
  });

  it("rechaza un javascript: o un http:// en un enlace de tipo url", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const url = (value) => post(actor, { ...base, icon: "instagram", kind: "url", label: "Red", value });

    expect((await url("javascript:alert(1)")).status).toBe(400);
    expect((await url("http://insegura.com")).status).toBe(400);
    expect((await url("no es una url")).status).toBe(400);
    expect((await url("https://www.instagram.com/conmomet")).status).toBe(201);
  });

  it("valida el valor según el tipo: email, teléfono y ruta interna", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const badEmail = await post(actor, { ...base, icon: "mail", kind: "email", label: "Mail", value: "sin-arroba" });
    const badPhone = await post(actor, { ...base, kind: "whatsapp", label: "WA", value: "llamame" });
    const badInternal = await post(actor, { ...base, icon: "briefcase", kind: "internal", label: "Empleo", value: "//evil.com" });
    const goodInternal = await post(actor, { ...base, group: "quick", icon: "briefcase", kind: "internal", label: "Empleo", value: "/trabaja-con-nosotros" });

    expect(badEmail.status).toBe(400);
    expect(badEmail.body.error).toMatch(/email/i);
    expect(badPhone.status).toBe(400);
    expect(badInternal.status).toBe(400);
    expect(goodInternal.status).toBe(201);
  });

  it("acepta una dirección con cualquier texto", async () => {
    const actor = await createActor({ permissions: ADMIN });

    const res = await post(actor, { ...base, icon: "pin", kind: "address", label: "Oficina", value: "578 N°1682, Quequén" });

    expect(res.status).toBe(201);
  });

  it("rechaza grupo, tipo o ícono inexistentes", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const ok = { group: "contact", kind: "email", label: "Mail", value: "a@b.com", icon: "mail" };

    expect((await post(actor, { ...ok, group: "footer" })).status).toBe(400);
    expect((await post(actor, { ...ok, kind: "fax" })).status).toBe(400);
    expect((await post(actor, { ...ok, icon: "skull" })).status).toBe(400);
  });

  it("al cambiar el tipo revalida el valor que ya tenía", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const l = await link("Mail", { value: "a@b.com" });

    const res = await as(actor).put(`/system-settings/site/links/${l.id}`).send({ kind: "phone" });

    expect(res.status).toBe(400);
    expect((await l.reload()).kind).toBe("email");
  });

  it("edita solo el valor sin tener que reenviar todo", async () => {
    const actor = await createActor({ permissions: ADMIN });
    const l = await link("Mail", { value: "a@b.com" });

    const res = await as(actor).put(`/system-settings/site/links/${l.id}`).send({ value: "nuevo@b.com" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ kind: "email", value: "nuevo@b.com", label: "Mail" });
  });

  it("devuelve 404 al editar o borrar un enlace que no existe", async () => {
    const actor = await createActor({ permissions: ADMIN });

    expect((await as(actor).put("/system-settings/site/links/999").send({ label: "X" })).status).toBe(404);
    expect((await as(actor).delete("/system-settings/site/links/999")).status).toBe(404);
  });
});
