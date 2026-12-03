"use strict";
// Contenido editable del sitio público (FLOWS.md §86): textos de los bloques de la landing, servicios, clientes
// y enlaces de contacto/pie. La ESTRUCTURA (qué bloques, orden, paleta) vive en el landing.json de la marca en el
// frontend; acá solo está lo que el cliente pisa. El frontend mezcla: la base manda campo por campo y, en las
// listas, solo si tiene filas.
//
// El ABM va bajo /system-settings/site y lo gobierna system_settings_update (sin permiso nuevo). La lectura
// pública (GET /public/site) es solo de lectura y va sin auth, igual que GET /public/media/type/:type.
const { sendServerError } = require("../helpers/httpErrors");
const { publicImageUrl, validateSiteImage, uploadSiteImage, deleteSiteImage } = require("../helpers/r2Storage");
const { SITE_ICON_KEYS } = require("../helpers/siteIcons");
const db = require("../models");

// ---------------------------------------------------------------- validación

const str = (v) => (typeof v === "string" ? v.trim() : "");

// Campos editables por tipo de bloque (lista blanca: cualquier otra clave se descarta). La imagen del hero no
// está: viaja por la carpeta de marca, no por el ABM.
const BLOCK_FIELDS = {
  hero: { strings: ["eyebrow", "subtitle", "primaryCta", "secondaryCta", "imageAlt"] },
  about: { strings: ["eyebrow", "title", "banner"], lists: ["paragraphs"] },
  services: { strings: ["eyebrow", "title"] },
  works: { strings: ["eyebrow", "title", "empty"] },
  clients: { strings: ["eyebrow", "title", "subtitle"] },
  contact: { strings: ["eyebrow", "title", "subtitle"] },
};
const MAX_STRING = 1000;
const MAX_LIST_ITEMS = 6;
const MAX_LIST_ITEM_LENGTH = 2000;

// Un campo vacío NO se guarda: significa "volver al texto del manifiesto". Por eso no hay forma de dejar un
// campo en blanco pisando al del archivo.
function sanitizeBlockContent(type, content) {
  if (content === null || typeof content !== "object" || Array.isArray(content)) {
    return { error: "El contenido del bloque debe ser un objeto." };
  }
  const spec = BLOCK_FIELDS[type];
  const clean = {};
  for (const field of spec.strings) {
    if (content[field] === undefined) continue;
    if (typeof content[field] !== "string") return { error: `El campo "${field}" debe ser texto.` };
    const value = content[field].trim();
    if (value.length > MAX_STRING) return { error: `El campo "${field}" no puede superar los ${MAX_STRING} caracteres.` };
    if (value) clean[field] = value;
  }
  for (const field of spec.lists || []) {
    if (content[field] === undefined) continue;
    if (!Array.isArray(content[field]) || content[field].some((v) => typeof v !== "string")) {
      return { error: `El campo "${field}" debe ser una lista de textos.` };
    }
    const items = content[field].map((v) => v.trim()).filter(Boolean);
    if (items.length > MAX_LIST_ITEMS) return { error: `El campo "${field}" admite hasta ${MAX_LIST_ITEMS} párrafos.` };
    if (items.some((v) => v.length > MAX_LIST_ITEM_LENGTH)) {
      return { error: `Cada elemento de "${field}" puede tener hasta ${MAX_LIST_ITEM_LENGTH} caracteres.` };
    }
    if (items.length) clean[field] = items;
  }
  return { content: clean };
}

const LINK_GROUPS = ["contact", "quick"];
const LINK_KINDS = ["whatsapp", "phone", "email", "address", "url", "internal"];
const DIGITS_RE = /^\+?[0-9]{6,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOGO_FILE_RE = /^[a-z0-9-]+\.(jpg|jpeg|png|svg|webp)$/;

// Teléfonos y WhatsApp se aceptan "como se escriben" (con espacios, guiones, paréntesis) y se guardan solo con dígitos.
function normalizeLinkValue(kind, raw) {
  const value = str(raw);
  return kind === "whatsapp" || kind === "phone" ? value.replace(/[\s().-]/g, "") : value;
}

// El `value` según el `kind` es lo que impide que entre un `javascript:` por el ABM: el frontend arma el href.
function linkValueError(kind, value) {
  if (!value) return "El valor del enlace es obligatorio.";
  if (value.length > 255) return "El valor del enlace no puede superar los 255 caracteres.";
  switch (kind) {
    case "whatsapp":
    case "phone":
      return DIGITS_RE.test(value) ? null : "El teléfono debe tener solo números (entre 6 y 20), con + opcional al inicio.";
    case "email":
      return EMAIL_RE.test(value) ? null : "El email no es válido.";
    case "url":
      try {
        return new URL(value).protocol === "https:" ? null : "La URL debe empezar con https://";
      } catch {
        return "La URL no es válida.";
      }
    case "internal":
      return value.startsWith("/") && !value.startsWith("//") ? null : "La ruta interna debe empezar con /";
    default:
      return null; // address: cualquier texto (se busca en el mapa)
  }
}

function iconError(icon) {
  return SITE_ICON_KEYS.includes(icon) ? null : "El ícono elegido no es válido.";
}

function activeError(v) {
  return typeof v === "boolean" ? null : "is_active debe ser verdadero o falso.";
}

// Cada parse devuelve { values } o { error }. `existing` (update) completa lo que no viene en el body.
function parseService(body, existing) {
  const values = {};
  if (!existing || body.title !== undefined) {
    const title = str(body.title);
    if (!title) return { error: "El título del servicio es obligatorio." };
    if (title.length > 150) return { error: "El título no puede superar los 150 caracteres." };
    values.title = title;
  }
  if (!existing || body.icon !== undefined) {
    const icon = str(body.icon);
    const error = iconError(icon);
    if (error) return { error };
    values.icon = icon;
  }
  if (body.text !== undefined) {
    const text = str(body.text);
    if (text.length > 1000) return { error: "El texto no puede superar los 1000 caracteres." };
    values.text = text || null;
  }
  if (body.bullets !== undefined) {
    if (!Array.isArray(body.bullets) || body.bullets.some((b) => typeof b !== "string")) {
      return { error: "Los puntos deben ser una lista de textos." };
    }
    const bullets = body.bullets.map((b) => b.trim()).filter(Boolean);
    if (bullets.length > 10) return { error: "Un servicio admite hasta 10 puntos." };
    if (bullets.some((b) => b.length > 300)) return { error: "Cada punto puede tener hasta 300 caracteres." };
    values.bullets = bullets;
  }
  if (body.is_active !== undefined) {
    const error = activeError(body.is_active);
    if (error) return { error };
    values.is_active = body.is_active;
  }
  return { values };
}

function parseClient(body, existing) {
  const values = {};
  if (!existing || body.name !== undefined) {
    const name = str(body.name);
    if (!name) return { error: "El nombre del cliente es obligatorio." };
    if (name.length > 100) return { error: "El nombre no puede superar los 100 caracteres." };
    values.name = name;
  }
  if (body.short_name !== undefined || !existing) {
    const short = str(body.short_name) || str(body.name ?? existing?.name).slice(0, 3);
    if (short.length > 8) return { error: "La sigla no puede superar los 8 caracteres." };
    values.short_name = short.toUpperCase();
  }
  if (body.logo_file !== undefined) {
    const file = str(body.logo_file);
    if (file && !LOGO_FILE_RE.test(file)) {
      return { error: "El archivo del logo debe estar en minúsculas, con números y guiones, y terminar en .jpg, .png, .svg o .webp." };
    }
    values.logo_file = file || null;
  }
  if (body.is_active !== undefined) {
    const error = activeError(body.is_active);
    if (error) return { error };
    values.is_active = body.is_active;
  }
  return { values };
}

function parseLink(body, existing) {
  const values = {};
  if (!existing || body.group !== undefined) {
    if (!LINK_GROUPS.includes(body.group)) return { error: "El grupo del enlace debe ser contact o quick." };
    values.group = body.group;
  }
  if (!existing || body.kind !== undefined) {
    if (!LINK_KINDS.includes(body.kind)) return { error: "El tipo de enlace no es válido." };
    values.kind = body.kind;
  }
  if (!existing || body.label !== undefined) {
    const label = str(body.label);
    if (!label) return { error: "El texto del enlace es obligatorio." };
    if (label.length > 120) return { error: "El texto no puede superar los 120 caracteres." };
    values.label = label;
  }
  if (!existing || body.icon !== undefined) {
    const icon = str(body.icon);
    const error = iconError(icon);
    if (error) return { error };
    values.icon = icon;
  }
  // El valor se revalida contra el tipo si cambia cualquiera de los dos.
  if (!existing || body.value !== undefined || body.kind !== undefined) {
    const kind = values.kind || existing.kind;
    const value = normalizeLinkValue(kind, body.value !== undefined ? body.value : existing?.value);
    const error = linkValueError(kind, value);
    if (error) return { error };
    values.value = value;
  }
  if (body.is_active !== undefined) {
    const error = activeError(body.is_active);
    if (error) return { error };
    values.is_active = body.is_active;
  }
  return { values };
}

// ---------------------------------------------------------------- serialización

// Sin timestamps a propósito: el sitio no los usa y con `underscored` salen en camelCase.
const serializeBlock = (b) => ({ block_type: b.block_type, content: b.content || {}, is_visible: b.is_visible });
const serializeService = (s) => ({
  id: s.id, title: s.title, text: s.text || "", bullets: s.bullets || [], icon: s.icon,
  display_order: s.display_order, is_active: s.is_active,
});
const serializeClient = (c) => ({
  id: c.id, name: c.name, short_name: c.short_name, logo_file: c.logo_file ?? null,
  display_order: c.display_order, is_active: c.is_active,
});
const serializeLink = (l) => ({
  id: l.id, group: l.group, kind: l.kind, label: l.label, value: l.value, icon: l.icon,
  display_order: l.display_order, is_active: l.is_active,
});

const ORDER = [["display_order", "ASC"], ["id", "ASC"]];

// `image` es la URL para mostrar (pública fija o firmada); la referencia guardada (`image_url`) no sale.
async function withServiceImage(service) {
  return { ...serializeService(service), image: service.image_url ? await publicImageUrl(service.image_url) : null };
}

async function loadSite({ onlyActive }) {
  const [blocks, services, clients, links] = await Promise.all([
    db.SiteBlockText.findAll({ order: [["block_type", "ASC"]] }),
    db.SiteService.findAll({ order: ORDER }),
    db.SiteClient.findAll({ order: ORDER }),
    db.SiteLink.findAll({ order: ORDER }),
  ]);
  const visible = (rows) => (onlyActive ? rows.filter((r) => r.is_active) : rows);
  return {
    // Los bloques ocultos se devuelven con is_visible=false: el frontend necesita saberlo para sacarlos del menú.
    blocks: blocks.map(serializeBlock),
    services: await Promise.all(visible(services).map(withServiceImage)),
    clients: visible(clients).map(serializeClient),
    links: visible(links).map(serializeLink),
    // ¿Alguna vez se cargó algo, aunque hoy esté todo desactivado? El sitio usa la lista de la base solo si sí:
    // sin filas manda el manifiesto, pero desactivar todo tiene que ocultar la sección, no volver al archivo.
    touched: {
      services: services.length > 0,
      clients: clients.length > 0,
      contact_links: links.some((l) => l.group === "contact"),
      quick_links: links.some((l) => l.group === "quick"),
    },
  };
}

// Imágenes del carrusel de la portada: los `banner` activos de Artículos/Portada, en orden, con la URL ya resuelta
// (pública fija o firmada si es vieja). El título es el texto alternativo. Una que no se pueda resolver se omite.
async function loadHeroImages() {
  const rows = await db.Media.findAll({
    where: { type: "banner", is_active: true },
    order: [["order", "ASC"], ["created_at", "DESC"]],
  });
  const images = await Promise.all(rows.map(async (m) => ({ url: await publicImageUrl(m.url), alt: m.title || "" })));
  return images.filter((img) => img.url);
}

// ---------------------------------------------------------------- CRUD de las tres listas

async function nextOrder(Model) {
  const max = await Model.max("display_order");
  return Number.isFinite(max) ? max + 1 : 0;
}

// Genera create / update / destroy / reorder para una lista ordenable.
function listHandlers({ Model, parse, serialize, notFound, onDestroy }) {
  return {
    create: async (req, res) => {
      try {
        const { values, error } = parse(req.body || {}, null);
        if (error) return res.status(400).json({ error });
        const item = await Model.create({ ...values, display_order: await nextOrder(Model) });
        return res.status(201).json({ data: await serialize(item) });
      } catch (err) {
        return sendServerError(res, err);
      }
    },

    update: async (req, res) => {
      try {
        const item = await Model.findByPk(req.params.id);
        if (!item) return res.status(404).json({ error: notFound });
        const { values, error } = parse(req.body || {}, item);
        if (error) return res.status(400).json({ error });
        await item.update(values);
        return res.status(200).json({ data: await serialize(item) });
      } catch (err) {
        return sendServerError(res, err);
      }
    },

    destroy: async (req, res) => {
      try {
        const item = await Model.findByPk(req.params.id);
        if (!item) return res.status(404).json({ error: notFound });
        await item.destroy();
        if (onDestroy) await onDestroy(item);
        return res.status(200).json({ message: "Eliminado correctamente." });
      } catch (err) {
        return sendServerError(res, err);
      }
    },

    // Mismo patrón que mediaController.reorder: recibe { orderedIds } y escribe el índice del array.
    reorder: async (req, res) => {
      const { orderedIds } = req.body || {};
      if (!Array.isArray(orderedIds) || orderedIds.length === 0 || !orderedIds.every((id) => Number.isInteger(id) && id > 0)) {
        return res.status(400).json({ error: "orderedIds debe ser un array de ids con al menos un elemento." });
      }
      try {
        await db.sequelize.transaction(async (transaction) => {
          await Promise.all(orderedIds.map((id, index) => Model.update({ display_order: index }, { where: { id }, transaction })));
        });
        return res.status(200).json({ message: "Orden actualizado correctamente." });
      } catch (err) {
        return sendServerError(res, err);
      }
    },
  };
}

module.exports = {
  // GET /public/site — sin auth, solo lo activo. Suma las imágenes de la portada (Media `banner`, FLOWS.md §90
  // Etapa 4) para que vengan con la página, sin un fetch extra desde el navegador.
  publicGet: async (req, res) => {
    try {
      const [site, hero_images] = await Promise.all([loadSite({ onlyActive: true }), loadHeroImages()]);
      return res.status(200).json({ data: { ...site, hero_images } });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // GET /system-settings/site — para el ABM: incluye lo inactivo.
  getAll: async (req, res) => {
    try {
      return res.status(200).json({ data: await loadSite({ onlyActive: false }) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // PUT /system-settings/site/blocks/:type — upsert del texto de un bloque. `content` reemplaza al anterior
  // entero (lo que no viene vuelve al manifiesto); `is_visible` es opcional.
  updateBlock: async (req, res) => {
    try {
      const { type } = req.params;
      if (!Object.prototype.hasOwnProperty.call(BLOCK_FIELDS, type)) {
        return res.status(400).json({ error: "Tipo de bloque desconocido." });
      }
      const { content, is_visible } = req.body || {};
      const values = {};
      if (content !== undefined) {
        const result = sanitizeBlockContent(type, content);
        if (result.error) return res.status(400).json({ error: result.error });
        values.content = result.content;
      }
      if (is_visible !== undefined) {
        if (typeof is_visible !== "boolean") return res.status(400).json({ error: "is_visible debe ser verdadero o falso." });
        values.is_visible = is_visible;
      }

      const existing = await db.SiteBlockText.findOne({ where: { block_type: type } });
      const block = existing
        ? await existing.update(values)
        : await db.SiteBlockText.create({ block_type: type, ...values });
      return res.status(200).json({ data: serializeBlock(block) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  services: {
    ...listHandlers({
      Model: db.SiteService,
      parse: parseService,
      serialize: withServiceImage,
      notFound: "Servicio no encontrado.",
      // El archivo no sirve más: el servicio borrado no se puede recuperar desde el ABM.
      onDestroy: (service) => deleteSiteImage(service.image_url),
    }),

    // POST /system-settings/site/services/:id/image (multipart `file`) — imagen de fondo de la tarjeta (§90 Etapa 5).
    // Sube la nueva, la guarda y recién después borra la anterior: si algo falla, el servicio apunta a una que existe.
    uploadImage: async (req, res) => {
      try {
        const service = await db.SiteService.findByPk(req.params.id);
        if (!service) return res.status(404).json({ error: "Servicio no encontrado." });
        const error = validateSiteImage(req.file);
        if (error) return res.status(400).json({ error });

        const previous = service.image_url;
        await service.update({ image_url: await uploadSiteImage(req.file, "services") });
        if (previous) await deleteSiteImage(previous);
        return res.status(200).json({ data: await withServiceImage(service) });
      } catch (err) {
        return sendServerError(res, err);
      }
    },

    // DELETE /system-settings/site/services/:id/image — la tarjeta vuelve a ser lisa.
    removeImage: async (req, res) => {
      try {
        const service = await db.SiteService.findByPk(req.params.id);
        if (!service) return res.status(404).json({ error: "Servicio no encontrado." });
        const previous = service.image_url;
        if (previous) {
          await service.update({ image_url: null });
          await deleteSiteImage(previous);
        }
        return res.status(200).json({ data: await withServiceImage(service) });
      } catch (err) {
        return sendServerError(res, err);
      }
    },
  },
  clients: listHandlers({ Model: db.SiteClient, parse: parseClient, serialize: serializeClient, notFound: "Cliente no encontrado." }),
  links: listHandlers({ Model: db.SiteLink, parse: parseLink, serialize: serializeLink, notFound: "Enlace no encontrado." }),
};
