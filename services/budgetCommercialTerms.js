// Condiciones comerciales PROPUESTAS en el presupuesto (PLAN_ANTICIPO_ACTUALIZACION.md etapa 2, FLOWS.md §110): % de anticipo y modo de actualización.
// Son una propuesta: la palabra final la tiene la OC del cliente (etapa 3), que se coteja contra esto. Nunca bloquean nada.
const adjustmentTypes = require("./adjustmentTypeService");

const FIELDS = ["advance_percent", "allows_adjustment", "adjustment_type", "adjustment_notes"];
const NOTES_MAX = 5000;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const isBlank = (v) => v === null || v === "";

function parseAdvance(raw) {
  if (isBlank(raw)) return null;
  const n = Number(typeof raw === "string" ? raw.replace(",", ".") : raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw fail("El anticipo tiene que ser un porcentaje entre 0 y 100.");
  return Math.round(n * 100) / 100;
}

function parseAllows(raw) {
  if (isBlank(raw)) return null;
  if (raw === true || raw === "true" || raw === 1 || raw === "1") return true;
  if (raw === false || raw === "false" || raw === 0 || raw === "0") return false;
  throw fail("La actualización tiene que ser: sin definir, sin actualización o con actualización.");
}

/**
 * Valida y arma los valores de las condiciones comerciales para un alta o una edición.
 * - `body`: lo que mandó el cliente; un campo ausente (undefined) no se toca.
 * - `current`: el presupuesto que se edita (null en un alta); de ahí salen los valores que no vinieron y el tipo de actualización que se puede conservar
 *   aunque se haya desactivado.
 * Reglas: anticipo 0–100 con 2 decimales; con actualización el tipo es obligatorio y sale del catálogo (existe y está activo, salvo el que ya tenía);
 * sin actualización o sin definir, el tipo y el detalle se limpian.
 * @returns {Promise<object>} solo los campos que hay que escribir (puede ser vacío)
 */
async function resolveCommercialTerms(body, { current = null, transaction } = {}) {
  const touched = FIELDS.some((f) => body[f] !== undefined);
  if (!touched) return {};

  const advance = body.advance_percent !== undefined ? parseAdvance(body.advance_percent) : (current ? (current.advance_percent === null ? null : Number(current.advance_percent)) : null);
  const allows = body.allows_adjustment !== undefined ? parseAllows(body.allows_adjustment) : (current ? current.allows_adjustment : null);

  let type = null;
  let notes = null;
  if (allows === true) {
    type = body.adjustment_type !== undefined ? (isBlank(body.adjustment_type) ? null : String(body.adjustment_type)) : (current ? current.adjustment_type : null);
    if (!type) throw fail("Elegí el tipo de actualización.");
    await adjustmentTypes.assertUsable(type, { allowKeys: current && current.adjustment_type ? [current.adjustment_type] : [], transaction });
    const rawNotes = body.adjustment_notes !== undefined ? body.adjustment_notes : (current ? current.adjustment_notes : null);
    notes = isBlank(rawNotes) || rawNotes === undefined ? null : (String(rawNotes).trim().slice(0, NOTES_MAX) || null);
  }

  return { advance_percent: advance, allows_adjustment: allows, adjustment_type: type, adjustment_notes: notes };
}

module.exports = { FIELDS, resolveCommercialTerms };
