"use strict";
// Total de los materiales de una OCA de horas hombre (PLAN_MATERIALES_OCA.md, FLOWS.md §99): precio general cargado a mano + margen (porcentaje o monto),
// la misma regla que el margen de los materiales de Presupuestos (costo x (1 + %/100), redondeado a 2 decimales). Pura: la usan la API y Facturación.

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v) => Number(v) || 0;

/**
 * @param {object} oca OCA con `materials_cost`, `materials_margin_type` ('percent'|'amount'), `materials_margin_value` y `materialItems` (solo importa si hay).
 * @returns {{ hasMaterials: boolean, priced: boolean, cost: number, margin: number, total: number }}
 *   - hasMaterials: la OCA tiene al menos un material cargado (sin materiales no hay nada que cobrar, aunque haya un precio guardado).
 *   - priced: el precio de los materiales está cargado (> 0).
 *   - total: 0 si no hay materiales o no hay precio.
 */
function computeOcaMaterialsTotal(oca) {
  const hasMaterials = (oca.materialItems || []).length > 0;
  const cost = round2(num(oca.materials_cost));
  const priced = cost > 0;
  if (!hasMaterials || !priced) return { hasMaterials, priced, cost: hasMaterials ? cost : 0, margin: 0, total: 0 };
  const value = num(oca.materials_margin_value);
  const margin = oca.materials_margin_type === "amount" ? round2(value) : round2((cost * value) / 100);
  return { hasMaterials, priced, cost, margin, total: round2(cost + margin) };
}

module.exports = { computeOcaMaterialsTotal };
