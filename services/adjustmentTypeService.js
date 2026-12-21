// Catálogo de tipos de actualización de precios (PLAN_ANTICIPO_ACTUALIZACION.md etapa 1, FLOWS.md §109).
// Punto único para validar un tipo contra la tabla: lo usan las OC, los ajustes de factura y (etapa 2) los presupuestos.
const db = require("../models");

const DEFAULT_KEY = "ipc_indec";
const KEY_MAX = 40;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** "Dólar BNA (venta)" -> "dolar_bna_venta". Sin tildes, minúsculas, solo [a-z0-9_]. Vacío -> "tipo". */
function slugify(name) {
  const slug = String(name || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, KEY_MAX)
    .replace(/_+$/g, "");
  return slug || "tipo";
}

/** Clave libre para un tipo nuevo: la del nombre, con sufijo _2, _3… si ya existe (sin pasarse de 40 caracteres). */
async function generateKey(name, { transaction } = {}) {
  const base = slugify(name);
  const taken = new Set((await db.AdjustmentType.findAll({ attributes: ["key"], transaction })).map((t) => t.key));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${base.slice(0, KEY_MAX - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Valida que `key` sea un tipo del catálogo y lo devuelve.
 * - No existe -> 400 "El tipo de ajuste no es válido."
 * - Está desactivado -> 400, salvo que esté en `allowKeys` (los que el registro que se edita ya tenía: se siguen mostrando y se pueden conservar).
 */
async function assertUsable(key, { allowKeys = [], transaction } = {}) {
  const type = await db.AdjustmentType.findOne({ where: { key: String(key) }, transaction });
  if (!type) throw fail("El tipo de ajuste no es válido.");
  if (!type.active && !allowKeys.includes(type.key)) {
    throw fail(`El tipo de actualización "${type.name}" está desactivado: elegí otro.`);
  }
  return type;
}

module.exports = { DEFAULT_KEY, slugify, generateKey, assertUsable };
