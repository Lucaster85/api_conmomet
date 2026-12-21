// Parte pura (sin base de datos) del cálculo de saldos de Facturación: constantes, redondeos y lo ya facturado. Vive aparte de billingService.js para
// poder testearse sin DB. billingService.js la importa y la re-exporta.

const CONCEPTS = ["materials", "labor"];
const CURRENCIES = ["ARS", "USD"];
// Tolerancia de un centavo: los montos se redondean a 2 decimales y el porcentaje a 4.
const TOLERANCE = 0.01;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const round4 = (n) => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
const num = (v) => Number(v) || 0;

/**
 * Suma lo facturado por moneda y concepto de una lista de facturas (con `lines`). Reglas (PLAN_ARCA.md §8, B9):
 * - Una factura anulada no suma (por eso anular libera el saldo).
 * - Una NOTA DE CRÉDITO RESTA, pero solo si ya fue emitida en ARCA (un borrador no libera saldo: se podría facturar de nuevo sobre él y
 *   después descartar la nota) y solo si su factura original sigue en la lista. Cuando una NC total deja la original anulada, la original ya
 *   no suma y su NC tampoco resta: si no, se descontaría dos veces.
 * - Una NOTA DE DÉBITO no toca el saldo del presupuesto: es un cargo adicional (intereses, diferencia de cambio), no avance facturado.
 */
function sumBilled(invoices) {
  const billed = {};
  for (const currency of CURRENCIES) billed[currency] = { materials: 0, labor: 0 };
  const liveIds = new Set(invoices.filter((inv) => inv.status !== "cancelled").map((inv) => inv.id));
  for (const invoice of invoices) {
    if (invoice.status === "cancelled") continue;
    const kind = invoice.kind || "invoice";
    if (kind === "debit_note") continue;
    let sign = 1;
    if (kind === "credit_note") {
      if (invoice.arca_status !== "authorized") continue;
      if (!liveIds.has(invoice.associated_invoice_id)) continue;
      sign = -1;
    }
    for (const line of invoice.lines || []) {
      if (!billed[invoice.currency] || billed[invoice.currency][line.concept] === undefined) continue;
      billed[invoice.currency][line.concept] += sign * num(line.net_amount);
    }
  }
  for (const currency of CURRENCIES) {
    for (const concept of CONCEPTS) billed[currency][concept] = round2(billed[currency][concept]);
  }
  return billed;
}

/**
 * Recorta las facturas a las líneas que cumplen `predicate` (por ejemplo, las de un presupuesto o las de una OC). Una factura que cobra varios
 * presupuestos aparece en cada uno con la parte que le toca: el neto, el IVA y el total se prorratean por el neto de las líneas que quedan. Las que
 * quedan sin líneas se descartan. Una factura que entra completa se devuelve tal cual. (PLAN_ARCA.md §3.2, FLOWS.md §70.)
 */
function scopeInvoices(invoices, predicate) {
  const scoped = [];
  for (const invoice of invoices) {
    const all = invoice.lines || [];
    const lines = all.filter(predicate);
    if (lines.length === 0) continue;
    if (lines.length === all.length) {
      scoped.push(invoice);
      continue;
    }
    const scopeNet = lines.reduce((acc, l) => acc + num(l.net_amount), 0);
    const fullNet = all.reduce((acc, l) => acc + num(l.net_amount), 0);
    const ratio = fullNet > 0 ? scopeNet / fullNet : 0;
    scoped.push({
      ...invoice,
      lines,
      shared: true,
      net_amount: round2(num(invoice.net_amount) * ratio),
      iva_amount: round2(num(invoice.iva_amount) * ratio),
      total_amount: round2(num(invoice.total_amount) * ratio),
      full_total_amount: round2(num(invoice.total_amount)),
    });
  }
  return scoped;
}

/**
 * "Facturar un % del total del presupuesto" (PLAN_ANTICIPO_ACTUALIZACION.md etapa 4, FLOWS.md §112). Reparte lo pedido PRIMERO en materiales y después en mano de obra.
 * Función pura; el front tiene su espejo en utils/billing.ts.
 *
 * - `total`: lo que vale el presupuesto en la moneda (base neta con bonificación de materiales + mano de obra). El % es sobre el TOTAL, no sobre el saldo.
 * - `balances`: el saldo de cada concepto (el menor entre el del presupuesto y el de la OC, si la línea va contra una OC con monto).
 * - Se pasa `percent` o `amount`; el otro se recalcula (el % a 4 decimales, el monto a 2).
 * Materiales toma `min(monto, saldo de materiales)` y mano de obra el resto, de modo que las partes suman EXACTO el monto. Si el monto supera el saldo total, 400 con el máximo posible.
 * @returns {{ total:number, percent:number, amount:number, parts:{ materials:number, labor:number } }}
 */
function splitTotalPercent({ total, balances, percent = null, amount = null }) {
  const fail = (message) => Object.assign(new Error(message), { status: 400 });
  const whole = round2(total);
  if (!(whole > TOLERANCE)) throw fail("El presupuesto no tiene importe para facturar en esta moneda.");
  const available = { materials: Math.max(num(balances && balances.materials), 0), labor: Math.max(num(balances && balances.labor), 0) };

  let wanted;
  let pct;
  if (num(amount) > 0) {
    wanted = round2(amount);
    pct = round4((wanted / whole) * 100);
  } else if (num(percent) > 0) {
    pct = round4(percent);
    wanted = round2((whole * pct) / 100);
  } else {
    throw fail("Indicá el porcentaje o el monto a facturar.");
  }
  if (!(wanted > 0)) throw fail("El monto a facturar es demasiado chico.");

  const left = round2(available.materials + available.labor);
  if (wanted > left + TOLERANCE) {
    const max = round4((left / whole) * 100).toLocaleString("es-AR", { maximumFractionDigits: 4 });
    throw fail(`El % pedido supera el saldo del presupuesto (máximo ${max}%).`);
  }

  const materials = round2(Math.min(wanted, available.materials));
  const labor = round2(Math.min(wanted - materials, available.labor));
  return { total: whole, percent: pct, amount: round2(materials + labor), parts: { materials, labor } };
}

module.exports = { CONCEPTS, CURRENCIES, TOLERANCE, round2, round4, num, sumBilled, scopeInvoices, splitTotalPercent };
