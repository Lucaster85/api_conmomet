"use strict";
// Bucket público de imágenes del sitio (helpers/r2Storage.js, FLOWS.md §90 Etapa 3): a qué bucket va cada
// operación según el prefijo de la URL, y la caída al bucket privado cuando el público no está configurado.
// El cliente S3 se espía (send) para no salir a la red; la firma de URLs es offline.
process.env.STORAGE_PUBLIC_URL = "https://priv.example.com";
process.env.STORAGE_BUCKET = "bucket-privado";
process.env.STORAGE_ACCESS_KEY_ID = "AKIAFAKEFAKEFAKE";
process.env.STORAGE_SECRET_ACCESS_KEY = "fake-secret";
process.env.STORAGE_R2_ENDPOINT = "https://account-id.r2.cloudflarestorage.com";

const { S3Client } = require("@aws-sdk/client-s3");
const {
  validateSiteImage,
  uploadSiteImage,
  deleteSiteImage,
  publicImageUrl,
} = require("../../helpers/r2Storage");

const SITE_URL = "https://media.example.com";
let send;

const configureSite = () => {
  process.env.STORAGE_SITE_BUCKET = "bucket-sitio";
  process.env.STORAGE_SITE_PUBLIC_URL = `${SITE_URL}/`; // la barra final se ignora
};
const clearSite = () => {
  delete process.env.STORAGE_SITE_BUCKET;
  delete process.env.STORAGE_SITE_PUBLIC_URL;
};

const image = (extra = {}) => ({
  originalname: "image.jpeg",
  mimetype: "image/jpeg",
  size: 1000,
  buffer: Buffer.from("x"),
  ...extra,
});

beforeEach(() => {
  send = jest.spyOn(S3Client.prototype, "send").mockResolvedValue({});
});
afterEach(() => {
  send.mockRestore();
  clearSite();
});

describe("validateSiteImage", () => {
  it("acepta JPG, PNG y WebP", () => {
    expect(validateSiteImage(image())).toBeNull();
    expect(validateSiteImage(image({ mimetype: "image/png" }))).toBeNull();
    expect(validateSiteImage(image({ mimetype: "image/webp" }))).toBeNull();
  });

  it("rechaza SVG, otros tipos y la falta de archivo", () => {
    expect(validateSiteImage(image({ mimetype: "image/svg+xml" }))).toMatch(/JPG, PNG o WebP/);
    expect(validateSiteImage(image({ mimetype: "application/pdf" }))).toMatch(/JPG, PNG o WebP/);
    expect(validateSiteImage(undefined)).toMatch(/No se adjuntó/);
  });

  it("rechaza más de 8 MB, o del máximo que se pida", () => {
    expect(validateSiteImage(image({ size: 8 * 1024 * 1024 + 1 }))).toMatch(/8 MB/);
    expect(validateSiteImage(image({ size: 3 * 1024 * 1024 }), { maxBytes: 2 * 1024 * 1024 })).toMatch(/2 MB/);
  });
});

describe("uploadSiteImage", () => {
  it("con el bucket público sube ahí, con caché inmutable, y devuelve la URL pública", async () => {
    configureSite();

    const url = await uploadSiteImage(image({ mimetype: "image/webp", originalname: "foto.JPG" }), "hero");

    expect(url).toMatch(new RegExp(`^${SITE_URL}/site/hero/[0-9a-f-]{36}\\.webp$`));
    const { input } = send.mock.calls[0][0];
    expect(input.Bucket).toBe("bucket-sitio");
    expect(input.Key).toBe(url.slice(SITE_URL.length + 1));
    expect(input.ContentType).toBe("image/webp");
    expect(input.CacheControl).toBe("public, max-age=31536000, immutable");
  });

  it("sin el bucket público cae al privado, como uploadToR2", async () => {
    const url = await uploadSiteImage(image(), "works");

    expect(url).toMatch(/^https:\/\/priv\.example\.com\/site\/works\/[0-9a-f-]{36}\.jpeg$/);
    expect(send.mock.calls[0][0].input.Bucket).toBe("bucket-privado");
    expect(send.mock.calls[0][0].input.CacheControl).toBeUndefined();
  });

  it("con una sola de las dos variables también cae al privado", async () => {
    process.env.STORAGE_SITE_BUCKET = "bucket-sitio";

    await uploadSiteImage(image(), "works");

    expect(send.mock.calls[0][0].input.Bucket).toBe("bucket-privado");
  });
});

describe("deleteSiteImage", () => {
  it("una URL del bucket público se borra de ese bucket", async () => {
    configureSite();

    await deleteSiteImage(`${SITE_URL}/site/hero/abc.jpg`);

    expect(send.mock.calls[0][0].input).toEqual({ Bucket: "bucket-sitio", Key: "site/hero/abc.jpg" });
  });

  it("una URL del bucket privado va al deleteFromR2 de siempre", async () => {
    configureSite();

    await deleteSiteImage("https://priv.example.com/slider/abc.jpg");

    expect(send.mock.calls[0][0].input).toEqual({ Bucket: "bucket-privado", Key: "slider/abc.jpg" });
  });

  it("no borra fuera de site/ ni con segmentos sospechosos en el bucket público", async () => {
    configureSite();

    await deleteSiteImage(`${SITE_URL}/otra/abc.jpg`);
    await deleteSiteImage(`${SITE_URL}/site/../abc.jpg`);

    // Tienen el prefijo público, así que tampoco caen al privado: no se borra nada.
    expect(send).not.toHaveBeenCalled();
  });

  it("sin referencia no hace nada", async () => {
    await deleteSiteImage(null);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("publicImageUrl", () => {
  it("devuelve tal cual una URL del bucket público", async () => {
    configureSite();
    const url = `${SITE_URL}/site/works/abc.jpg`;

    await expect(publicImageUrl(url)).resolves.toBe(url);
  });

  it("firma por 6 h una imagen del bucket privado", async () => {
    configureSite();

    const signed = new URL(await publicImageUrl("https://priv.example.com/slider/abc.jpg"));

    expect(signed.hostname).toBe("bucket-privado.account-id.r2.cloudflarestorage.com");
    expect(signed.pathname).toBe("/slider/abc.jpg");
    expect(signed.searchParams.get("X-Amz-Expires")).toBe(String(6 * 60 * 60));
  });

  it("sin bucket público configurado firma todo", async () => {
    const signed = await publicImageUrl(`${SITE_URL}/site/works/abc.jpg`);

    expect(new URL(signed).hostname).toBe("bucket-privado.account-id.r2.cloudflarestorage.com");
  });

  it("devuelve null si no hay referencia o no se puede resolver", async () => {
    await expect(publicImageUrl(null)).resolves.toBeNull();
    await expect(publicImageUrl("no-es-una-url")).resolves.toBeNull();
  });
});
