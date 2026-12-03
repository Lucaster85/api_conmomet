const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const path = require("path");

const { randomUUID } = require("crypto");

const r2Client = new S3Client({
  region: "auto",
  endpoint: process.env.STORAGE_R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.STORAGE_ACCESS_KEY_ID,
    secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
  },
});

// Prefijos del bucket que NUNCA se exponen desde la app (ej. los dumps diarios de la base que sube
// el workflow daily-backup.yml). keyFromStoredUrl devuelve null para cualquier key que empiece así.
const BLOCKED_PREFIXES = ["backups/"];

/**
 * Convierte lo que hay guardado en la base (la "referencia canónica") en la key del bucket.
 * Es el único lugar que hace esta conversión: getFromR2, deleteFromR2 y getSignedFileUrl pasan por acá.
 *  - Saca el prefijo STORAGE_PUBLIC_URL; si no coincide, usa el pathname de la URL, así sigue
 *    andando si algún día cambia el dominio público (o si el bucket pasa a ser privado).
 *  - Quita query y hash, y decodifica.
 *  - Rechaza keys vacías, con "..", o que caigan en un prefijo bloqueado.
 * @param {string} value - URL/referencia guardada en la base
 * @returns {string|null} key válida, o null
 */
const keyFromStoredUrl = (value) => {
  if (!value || typeof value !== "string") return null;

  const publicUrl = process.env.STORAGE_PUBLIC_URL;
  let raw;
  if (publicUrl && value.startsWith(`${publicUrl}/`)) {
    raw = value.slice(publicUrl.length + 1);
  } else {
    try {
      raw = new URL(value).pathname;
    } catch {
      return null;
    }
  }

  let key;
  try {
    key = decodeURIComponent(raw.split(/[?#]/)[0]);
  } catch {
    return null;
  }
  key = key.replace(/^\/+/, "");

  // Las keys que genera uploadToR2 son "<carpeta>/<uuid>.<ext>": nunca llevan segmentos vacíos
  // ("a//b"), "." ni ".." (con "./backups/x" se esquivaba el prefijo bloqueado).
  if (!key || key.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  if (BLOCKED_PREFIXES.some((prefix) => key.startsWith(prefix))) return null;
  return key;
};

/**
 * Sube un archivo al bucket R2 y retorna su referencia canónica.
 * La referencia (`${STORAGE_PUBLIC_URL}/${key}`) es lo que se guarda en la base y funciona como
 * identificador: con el bucket privado NO se puede abrir directo, hay que pedir una URL firmada
 * (getSignedFileUrl / POST /files/signed-urls).
 * @param {Express.Multer.File} file - El archivo de multer (debe usar memoryStorage)
 * @param {string} folder - Carpeta destino dentro del bucket (ej: "sliders", "logos")
 * @returns {Promise<string>} Referencia canónica del archivo subido
 */
const uploadToR2 = async (file, folder = "general") => {
  // UUID garantiza unicidad incluso en uploads concurrentes desde móvil
  // donde el archivo siempre se llama "image.jpg"
  const uuid = randomUUID();
  const ext = path.extname(file.originalname).toLowerCase() || ".bin";
  const key = `${folder}/${uuid}${ext}`;

  await r2Client.send(
    new PutObjectCommand({
      Bucket: process.env.STORAGE_BUCKET,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
    })
  );

  return `${process.env.STORAGE_PUBLIC_URL}/${key}`;
};

/**
 * Elimina un archivo del bucket R2 dada su referencia canónica.
 * Si la referencia no es válida (o no es nuestra) no hace nada.
 * @param {string} url - Referencia canónica del archivo a eliminar
 */
const deleteFromR2 = async (url) => {
  const key = keyFromStoredUrl(url);
  if (!key) return;

  await r2Client.send(
    new DeleteObjectCommand({
      Bucket: process.env.STORAGE_BUCKET,
      Key: key,
    })
  );
};

/**
 * Lee un archivo del bucket R2 dada su referencia canónica (para entregarlo con descarga forzada,
 * ver fileController#download). Devuelve null si la referencia no es válida o está bloqueada.
 * @param {string} url - Referencia canónica del archivo
 * @returns {Promise<{ body: import("stream").Readable, contentType?: string, contentLength?: number, key: string } | null>}
 */
const getFromR2 = async (url) => {
  const key = keyFromStoredUrl(url);
  if (!key) return null;

  const result = await r2Client.send(
    new GetObjectCommand({ Bucket: process.env.STORAGE_BUCKET, Key: key })
  );
  return { body: result.Body, contentType: result.ContentType, contentLength: result.ContentLength, key };
};

/**
 * Genera una URL firmada (presigned GET) de corta vida para abrir un archivo del bucket privado.
 * La firma va dentro de la URL, así que sirve en <img>, <iframe> y en el visor de Office.
 * @param {string} storedUrl - Referencia canónica guardada en la base
 * @param {{ expiresIn?: number, downloadName?: string }} [opts] - expiresIn en segundos (default 600);
 *   downloadName fuerza "Content-Disposition: attachment" con ese nombre (opcional)
 * @returns {Promise<string|null>} URL firmada, o null si la referencia no es válida
 */
const getSignedFileUrl = async (storedUrl, { expiresIn = 600, downloadName } = {}) => {
  const key = keyFromStoredUrl(storedUrl);
  if (!key) return null;

  const params = { Bucket: process.env.STORAGE_BUCKET, Key: key };
  if (downloadName) {
    const safe = String(downloadName).replace(/[\\/\r\n"]/g, "_").slice(0, 200);
    params.ResponseContentDisposition = `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`;
  }
  return getSignedUrl(r2Client, new GetObjectCommand(params), { expiresIn });
};

// ---------------------------------------------------------------------------------------------
// Bucket PÚBLICO de imágenes del sitio web (FLOWS.md §90, Etapa 3).
//
// Las imágenes de la landing (portada, obras, servicios, logos de clientes) van a un bucket propio con
// dominio público: cada una tiene una URL fija que sirve la CDN de Cloudflare, cacheable para siempre
// porque el nombre lleva un uuid (reemplazar una imagen genera OTRO archivo). Los documentos de la app
// siguen en el bucket privado, que ni siquiera comparte nombre con este.
//
// Sin STORAGE_SITE_BUCKET + STORAGE_SITE_PUBLIC_URL (dev, staging o demo que todavía no lo tengan), todo
// cae al bucket privado y a las URLs firmadas de siempre: funciona igual que antes, solo que sin la caché.
// Las variables se leen en cada llamada (no al cargar el módulo) para que los tests puedan cambiarlas.

const SITE_IMAGE_TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const SITE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const SITE_CACHE_CONTROL = "public, max-age=31536000, immutable";
// Las firmadas de imágenes del sitio duran más que la regeneración de la landing (5 min): no vencen
// mientras la página está en caché.
const SITE_SIGNED_TTL = 6 * 60 * 60;

const siteStorage = () => {
  const bucket = process.env.STORAGE_SITE_BUCKET;
  const publicUrl = (process.env.STORAGE_SITE_PUBLIC_URL || "").replace(/\/+$/, "");
  return bucket && publicUrl ? { bucket, publicUrl } : null;
};

/**
 * Valida una imagen del sitio: JPG, PNG o WebP y hasta `maxBytes`. SVG no: desde un bucket público se
 * abre directo y puede llevar scripts.
 * @returns {string|null} mensaje de error para un 400, o null si es válida
 */
const validateSiteImage = (file, { maxBytes = SITE_IMAGE_MAX_BYTES } = {}) => {
  if (!file) return "No se adjuntó ninguna imagen.";
  if (!SITE_IMAGE_TYPES[file.mimetype]) return "La imagen tiene que ser JPG, PNG o WebP.";
  if (file.size > maxBytes) return `La imagen no puede pesar más de ${Math.round(maxBytes / (1024 * 1024))} MB.`;
  return null;
};

/** Key `site/...` de una URL del bucket público, o null si no es de ahí (o es sospechosa). */
const siteKeyFromUrl = (value) => {
  const site = siteStorage();
  if (!site || typeof value !== "string" || !value.startsWith(`${site.publicUrl}/`)) return null;
  const key = value.slice(site.publicUrl.length + 1).split(/[?#]/)[0];
  if (!key.startsWith("site/") || key.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return key;
};

/**
 * Sube una imagen del sitio. Con el bucket público configurado devuelve su URL pública fija
 * (`${STORAGE_SITE_PUBLIC_URL}/site/<folder>/<uuid>.<ext>`); si no, la sube al privado como uploadToR2.
 * La extensión sale del mimetype (ya validado), no del nombre que mandó el navegador.
 * @param {Express.Multer.File} file
 * @param {string} folder - "hero", "works", "services" o "clients"
 * @returns {Promise<string>} referencia a guardar en la base
 */
const uploadSiteImage = async (file, folder) => {
  const site = siteStorage();
  if (!site) return uploadToR2(file, `site/${folder}`);

  const ext = SITE_IMAGE_TYPES[file.mimetype] || path.extname(file.originalname).toLowerCase() || ".bin";
  const key = `site/${folder}/${randomUUID()}${ext}`;
  await r2Client.send(
    new PutObjectCommand({
      Bucket: site.bucket,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
      CacheControl: SITE_CACHE_CONTROL,
    })
  );
  return `${site.publicUrl}/${key}`;
};

/**
 * Borra una imagen del sitio. Si la URL empieza con STORAGE_SITE_PUBLIC_URL solo toca el bucket público
 * (y solo keys `site/...`); cualquier otra referencia (imágenes viejas del privado) va al deleteFromR2 de siempre.
 */
const deleteSiteImage = async (ref) => {
  if (!ref) return;
  const site = siteStorage();
  if (!site || typeof ref !== "string" || !ref.startsWith(`${site.publicUrl}/`)) return deleteFromR2(ref);
  // Con el prefijo público nunca se cae al privado: una key inválida simplemente no se borra.
  const key = siteKeyFromUrl(ref);
  if (key) await r2Client.send(new DeleteObjectCommand({ Bucket: site.bucket, Key: key }));
};

/**
 * URL para mostrar una imagen del sitio: la del bucket público tal cual; cualquier otra (imágenes viejas
 * o un ambiente sin bucket público) se firma por 6 h. Devuelve null si no se puede resolver.
 */
const publicImageUrl = async (ref, { expiresIn = SITE_SIGNED_TTL } = {}) => {
  if (!ref) return null;
  if (siteKeyFromUrl(ref)) return ref;
  try {
    return await getSignedFileUrl(ref, { expiresIn });
  } catch {
    return null;
  }
};

module.exports = {
  uploadToR2,
  deleteFromR2,
  getFromR2,
  getSignedFileUrl,
  keyFromStoredUrl,
  BLOCKED_PREFIXES,
  SITE_IMAGE_MAX_BYTES,
  validateSiteImage,
  uploadSiteImage,
  deleteSiteImage,
  publicImageUrl,
};
