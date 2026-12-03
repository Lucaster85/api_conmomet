"use strict";
// Artículos (Media) y el bucket público de imágenes del sitio (FLOWS.md §90, Etapa 3): los tipos que se ven en la
// web (`slider` = obras, `banner` = portada) se validan como imagen del sitio y se suben con uploadSiteImage; el
// resto sigue con uploadToR2. El acceso al bucket se mockea.
jest.mock("../../helpers/r2Storage", () => ({
  ...jest.requireActual("../../helpers/r2Storage"),
  uploadToR2: jest.fn(),
  deleteFromR2: jest.fn(),
  uploadSiteImage: jest.fn(),
  deleteSiteImage: jest.fn(),
  publicImageUrl: jest.fn(),
}));

const db = require("../../models");
const { uploadToR2, uploadSiteImage, deleteSiteImage, publicImageUrl } = require("../../helpers/r2Storage");
const { createActor, as, request, app } = require("../helpers/auth");

const JPG = { filename: "foto.jpg", contentType: "image/jpeg" };
const SVG = { filename: "logo.svg", contentType: "image/svg+xml" };
const SITE = "https://media.example.com";

beforeEach(() => {
  jest.clearAllMocks();
  uploadSiteImage.mockImplementation(async (_file, folder) => `${SITE}/site/${folder}/nuevo.jpg`);
  uploadToR2.mockResolvedValue("https://priv.example.com/logo/x.png");
  publicImageUrl.mockImplementation(async (ref) => `${ref}?resuelta`);
});

describe("POST /media/upload", () => {
  it("una obra (slider) va al bucket del sitio, en la carpeta works", async () => {
    const actor = await createActor({ permissions: ["media_write"] });

    const res = await as(actor).post("/media/upload")
      .field("type", "slider")
      .field("title", "Silo")
      .attach("file", Buffer.from("x"), JPG);

    expect(res.status).toBe(201);
    expect(uploadSiteImage).toHaveBeenCalledWith(expect.objectContaining({ mimetype: "image/jpeg" }), "works");
    expect(res.body.data.url).toBe(`${SITE}/site/works/nuevo.jpg`);
  });

  it("una imagen de portada (banner) va a la carpeta hero", async () => {
    const actor = await createActor({ permissions: ["media_write"] });

    await as(actor).post("/media/upload").field("type", "banner").field("title", "Silo").attach("file", Buffer.from("x"), JPG);

    expect(uploadSiteImage).toHaveBeenCalledWith(expect.anything(), "hero");
  });

  it("rechaza un SVG para el sitio con 400 y no sube nada", async () => {
    const actor = await createActor({ permissions: ["media_write"] });

    const res = await as(actor).post("/media/upload")
      .field("type", "slider")
      .attach("file", Buffer.from("<svg/>"), SVG);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/JPG, PNG o WebP/);
    expect(uploadSiteImage).not.toHaveBeenCalled();
    expect(await db.Media.count()).toBe(0);
  });

  it("los demás tipos siguen en el bucket privado, sin la validación del sitio", async () => {
    const actor = await createActor({ permissions: ["media_write"] });

    const res = await as(actor).post("/media/upload").field("type", "logo").attach("file", Buffer.from("x"), SVG);

    expect(res.status).toBe(201);
    expect(uploadToR2).toHaveBeenCalledWith(expect.anything(), "logo");
    expect(uploadSiteImage).not.toHaveBeenCalled();
  });
});

describe("PUT /media/:id", () => {
  it("al reemplazar la imagen sube la nueva, guarda y recién después borra la anterior", async () => {
    const actor = await createActor({ permissions: ["media_update"] });
    const media = await db.Media.create({ type: "slider", url: "https://priv.example.com/slider/vieja.jpg" });

    const res = await as(actor).put(`/media/${media.id}`).attach("file", Buffer.from("x"), JPG);

    expect(res.status).toBe(200);
    expect((await media.reload()).url).toBe(`${SITE}/site/works/nuevo.jpg`);
    expect(deleteSiteImage).toHaveBeenCalledWith("https://priv.example.com/slider/vieja.jpg");
  });

  it("con una imagen inválida responde 400 y no toca la anterior", async () => {
    const actor = await createActor({ permissions: ["media_update"] });
    const media = await db.Media.create({ type: "banner", url: `${SITE}/site/hero/vieja.jpg` });

    const res = await as(actor).put(`/media/${media.id}`).attach("file", Buffer.from("x"), SVG);

    expect(res.status).toBe(400);
    expect((await media.reload()).url).toBe(`${SITE}/site/hero/vieja.jpg`);
    expect(deleteSiteImage).not.toHaveBeenCalled();
  });

  it("sin archivo no borra nada", async () => {
    const actor = await createActor({ permissions: ["media_update"] });
    const media = await db.Media.create({ type: "slider", url: `${SITE}/site/works/a.jpg` });

    await as(actor).put(`/media/${media.id}`).send({ title: "Nuevo título" });

    expect(deleteSiteImage).not.toHaveBeenCalled();
  });
});

describe("DELETE /media/:id", () => {
  it("borra el archivo con deleteSiteImage (que elige el bucket)", async () => {
    const actor = await createActor({ permissions: ["media_delete"] });
    const media = await db.Media.create({ type: "slider", url: `${SITE}/site/works/a.jpg` });

    const res = await as(actor).delete(`/media/${media.id}`);

    expect(res.status).toBe(200);
    expect(deleteSiteImage).toHaveBeenCalledWith(`${SITE}/site/works/a.jpg`);
  });
});

describe("Portada (banner): la descripción es el texto alternativo", () => {
  it("al subir sin descripción responde 400", async () => {
    const actor = await createActor({ permissions: ["media_write"] });

    const res = await as(actor).post("/media/upload").field("type", "banner").field("title", "  ").attach("file", Buffer.from("x"), JPG);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/descripción de la imagen es obligatoria/);
    expect(uploadSiteImage).not.toHaveBeenCalled();
  });

  it("al editar no se puede vaciar", async () => {
    const actor = await createActor({ permissions: ["media_update"] });
    const media = await db.Media.create({ type: "banner", title: "Silo", url: `${SITE}/site/hero/a.jpg` });

    const res = await as(actor).put(`/media/${media.id}`).field("title", "");

    expect(res.status).toBe(400);
    expect((await media.reload()).title).toBe("Silo");
  });
});

describe("PUT /media/:id — interruptor Visible", () => {
  it("is_active llega como texto en el multipart y no pisa los demás campos", async () => {
    const actor = await createActor({ permissions: ["media_update"] });
    const media = await db.Media.create({ type: "slider", title: "Silo", description: "Obra", url: `${SITE}/site/works/a.jpg` });

    const res = await as(actor).put(`/media/${media.id}`).field("is_active", "false");

    expect(res.status).toBe(200);
    await media.reload();
    expect(media.is_active).toBe(false);
    expect(media.title).toBe("Silo");
    expect(media.description).toBe("Obra");
  });
});

describe("GET /public/media/type/:type", () => {
  it("no devuelve los ocultos (el ABM sí los ve)", async () => {
    const actor = await createActor({ permissions: ["media_read"] });
    await db.Media.create({ type: "slider", title: "Visible", url: `${SITE}/site/works/a.jpg` });
    await db.Media.create({ type: "slider", title: "Oculta", url: `${SITE}/site/works/b.jpg`, is_active: false });

    const pub = await request(app).get("/public/media/type/slider");
    const abm = await as(actor).get("/media/type/slider");

    expect(pub.body.data.map((m) => m.title)).toEqual(["Visible"]);
    expect(abm.body.data).toHaveLength(2);
  });

  it("resuelve view_url con publicImageUrl y deja url intacta", async () => {
    await db.Media.create({ type: "slider", url: `${SITE}/site/works/a.jpg` });

    const res = await request(app).get("/public/media/type/slider");

    expect(res.status).toBe(200);
    expect(res.body.data[0].url).toBe(`${SITE}/site/works/a.jpg`);
    expect(res.body.data[0].view_url).toBe(`${SITE}/site/works/a.jpg?resuelta`);
  });
});
