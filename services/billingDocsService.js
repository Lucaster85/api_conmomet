// OC del cliente, cauciones y documentos extra del detalle de facturación (PLAN_ARCA.md etapa 6, FLOWS.md §69): lo que comparten los controllers y el detalle
// de facturación de un presupuesto (`GET /invoices/billables/:budgetId`).
const db = require("../models");
const { uploadToR2, deleteFromR2 } = require("../helpers/r2Storage");
const { suretyBondStatus, daysUntilExpiration } = require("./suretyBondService");
const { todayInArgentina } = require("../helpers/argentinaDate");
const billing = require("./billingService");
const progress = require("./budgetProgressService");

const toNum = (v) => (v === null || v === undefined ? null : Number(v));
const publicFileKey = (url) => (url ? url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, "") : null);

const orderInclude = [
  { model: db.ClientPurchaseOrderItem, as: "items" },
  { model: db.ClientPurchaseOrderFile, as: "files", include: [{ model: db.User, as: "uploader", attributes: ["id", "name", "lastname"] }] },
  { model: db.ClientPurchaseOrder, as: "replaces", attributes: ["id", "number"] },
  { model: db.User, as: "createdBy", attributes: ["id", "name", "lastname"] },
  { model: db.AdjustmentType, as: "adjustmentType", attributes: ["key", "name"] },
];

function serializePurchaseOrder(order, balance = null) {
  const { adjustmentType, ...data } = typeof order.toJSON === "function" ? order.toJSON() : order;
  return {
    ...data,
    // Nombre del tipo de actualización del catálogo (FLOWS.md §109), para no depender de un mapa fijo en el front.
    adjustment_type_name: adjustmentType ? adjustmentType.name : null,
    // Lo facturado contra la OC y su saldo (null si no tiene monto). Solo cuando quien llama lo calculó.
    billed: balance ? balance.billed : undefined,
    balance: balance ? balance.balance : undefined,
    amount: toNum(data.amount),
    advance_percent: toNum(data.advance_percent),
    items: (data.items || []).map((i) => ({ ...i, amount: toNum(i.amount) })).sort((a, b) => a.id - b.id),
  };
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const hasValue = (v) => v !== null && v !== undefined && v !== "";

/** Las condiciones comerciales PROPUESTAS de un presupuesto, como las devuelve el detalle de facturación (FLOWS.md §110). */
function commercialTermsOf(budget) {
  const b = typeof budget.toJSON === "function" ? budget.toJSON() : budget;
  return {
    advance_percent: hasValue(b.advance_percent) ? toNum(b.advance_percent) : null,
    allows_adjustment: b.allows_adjustment === null || b.allows_adjustment === undefined ? null : !!b.allows_adjustment,
    adjustment_type: b.adjustment_type || null,
    adjustment_type_name: (b.adjustmentType && b.adjustmentType.name) || b.adjustment_type_name || null,
    adjustment_notes: b.adjustment_notes || null,
  };
}

/**
 * Coteja lo PROPUESTO por el presupuesto con lo que fija la OC del cliente (PLAN_ANTICIPO_ACTUALIZACION.md etapa 3, FLOWS.md §111). Es solo información: nada se bloquea.
 * Función pura. `budget` y `order` pueden ser instancias o planos; el nombre del tipo sale de `adjustmentType.name` o de `adjustment_type_name`.
 *
 * - advance: `proposed` (null = el presupuesto no lo propuso) y `ordered` (null = la OC no lo dice). `status`:
 *     not_proposed  el presupuesto no propuso anticipo (aunque la OC lo traiga: no hay con qué cotejar)
 *     not_in_order  se propuso pero la OC no lo dice
 *     match         coinciden a 2 decimales
 *     differs       no coinciden
 * - adjustment: `proposed` / `ordered` = { allows, type, type_name }. La OC siempre dice algo: `allows_adjustment` false es "sin actualización". Coincide si los dos dicen
 *   "sin actualización" o si los dos actualizan con el MISMO tipo; el detalle de texto (libre) no se compara. Nunca da `not_in_order`.
 */
function compareCommercialTerms(budget, order) {
  const proposedTerms = commercialTermsOf(budget);
  const o = typeof order.toJSON === "function" ? order.toJSON() : order;

  const proposedAdvance = proposedTerms.advance_percent;
  const orderedAdvance = hasValue(o.advance_percent) ? toNum(o.advance_percent) : null;
  let advanceStatus;
  if (proposedAdvance === null) advanceStatus = "not_proposed";
  else if (orderedAdvance === null) advanceStatus = "not_in_order";
  else advanceStatus = round2(proposedAdvance) === round2(orderedAdvance) ? "match" : "differs";

  const proposedAdjustment = proposedTerms.allows_adjustment === null
    ? null
    : { allows: proposedTerms.allows_adjustment, type: proposedTerms.allows_adjustment ? proposedTerms.adjustment_type : null, type_name: proposedTerms.allows_adjustment ? proposedTerms.adjustment_type_name : null };
  const orderAllows = !!o.allows_adjustment;
  const orderedAdjustment = {
    allows: orderAllows,
    type: orderAllows ? o.adjustment_type || null : null,
    type_name: orderAllows ? ((o.adjustmentType && o.adjustmentType.name) || o.adjustment_type_name || null) : null,
  };
  let adjustmentStatus;
  if (proposedAdjustment === null) adjustmentStatus = "not_proposed";
  else if (proposedAdjustment.allows !== orderedAdjustment.allows) adjustmentStatus = "differs";
  else adjustmentStatus = !proposedAdjustment.allows || proposedAdjustment.type === orderedAdjustment.type ? "match" : "differs";

  return {
    advance: { proposed: proposedAdvance, ordered: orderedAdvance, status: advanceStatus },
    adjustment: { proposed: proposedAdjustment, ordered: orderedAdjustment, status: adjustmentStatus },
  };
}

/** true si alguna fila del cotejo dice "difiere" (que la OC no lo indique no cuenta como distinto). */
const termsDiffer = (comparison) => comparison.advance.status === "differs" || comparison.adjustment.status === "differs";

function serializeSuretyBond(bond, today = todayInArgentina()) {
  const data = typeof bond.toJSON === "function" ? bond.toJSON() : bond;
  return { ...data, amount: toNum(data.amount), status: suretyBondStatus(data, today), days_left: daysUntilExpiration(data, today) };
}

const serializeBillingFile = (file) => (typeof file.toJSON === "function" ? file.toJSON() : file);

const reloadPurchaseOrder = (id) => db.ClientPurchaseOrder.findByPk(id, { include: orderInclude });

/**
 * OC, cauciones y documentos de un presupuesto, listos para el detalle de facturación. Con el `budget` (instancia con su `adjustmentType`) suma sus condiciones
 * comerciales propuestas y, en cada OC vigente, el cotejo contra ellas (FLOWS.md §111).
 */
async function loadBudgetBillingDocs(budgetId, budget = null) {
  const today = todayInArgentina();
  const [orders, bonds, files, progressEntries] = await Promise.all([
    db.ClientPurchaseOrder.findAll({ where: { budget_id: budgetId }, include: orderInclude, order: [["date", "DESC"], ["id", "DESC"]] }),
    db.SuretyBond.findAll({
      where: { budget_id: budgetId },
      include: [{ model: db.ClientPurchaseOrder, as: "purchaseOrder", attributes: ["id", "number"] }],
      order: [["id", "DESC"]],
    }),
    db.BudgetBillingFile.findAll({ where: { budget_id: budgetId }, include: [{ model: db.User, as: "uploader", attributes: ["id", "name", "lastname"] }], order: [["id", "DESC"]] }),
    db.BudgetProgressEntry.findAll({
      where: { budget_id: budgetId },
      include: [
        { model: db.BudgetProgressEntryFile, as: "files", include: [{ model: db.User, as: "uploader", attributes: ["id", "name", "lastname"] }] },
        { model: db.User, as: "createdBy", attributes: ["id", "name", "lastname"] },
      ],
      order: [["date", "DESC"], ["id", "DESC"]],
    }),
  ]);
  const balances = await billing.purchaseOrderBalances(orders.map((o) => ({ id: o.id, currency: o.currency, amount: o.amount })));
  return {
    commercial_terms: budget ? commercialTermsOf(budget) : undefined,
    purchase_orders: orders.map((o) => {
      const serialized = serializePurchaseOrder(o, balances.get(o.id));
      if (budget && o.status === "active") serialized.terms_comparison = compareCommercialTerms(budget, o);
      return serialized;
    }),
    surety_bonds: bonds.map((b) => serializeSuretyBond(b, today)),
    billing_files: files.map(serializeBillingFile),
    progress_entries: progressEntries.map(progress.serializeEntry),
  };
}

/**
 * Por presupuesto: las OC vigentes (con lo facturado y el saldo de cada una) y sus números. Alimenta la columna "OC" del listado de facturación y la
 * elección de OC al armar una factura de varios presupuestos.
 */
async function purchaseOrderSummaries(budgetIds, { budgets = [] } = {}) {
  const map = new Map();
  if (!budgetIds.length) return map;
  const budgetById = new Map(budgets.map((b) => [b.id, b]));
  const orders = await db.ClientPurchaseOrder.findAll({
    where: { budget_id: budgetIds, status: "active" },
    attributes: ["id", "budget_id", "number", "concept", "currency", "amount", "advance_percent", "allows_adjustment", "adjustment_type"],
    order: [["id", "ASC"]],
  });
  const balances = await billing.purchaseOrderBalances(orders.map((o) => ({ id: o.id, currency: o.currency, amount: o.amount })));
  for (const o of orders) {
    const entry = map.get(o.budget_id) || { active_count: 0, numbers: [], orders: [], terms_differ: false };
    const balance = balances.get(o.id);
    entry.active_count += 1;
    entry.numbers.push(o.number);
    entry.orders.push({ id: o.id, number: o.number, concept: o.concept, currency: o.currency, amount: toNum(o.amount), billed: balance.billed, balance: balance.balance });
    // "Condiciones distintas a la OC" del listado: alguna OC vigente difiere de lo propuesto en el anticipo o en la actualización (FLOWS.md §111).
    const budget = budgetById.get(o.budget_id);
    if (budget && !entry.terms_differ && termsDiffer(compareCommercialTerms(budget, o))) entry.terms_differ = true;
    map.set(o.budget_id, entry);
  }
  return map;
}

/**
 * Sube los archivos que llegaron en el pedido a R2 y los registra con `createRecord(fileData)`. Devuelve los avisos de lo que no se pudo subir: la entidad ya
 * está guardada, así que un archivo que falla no tira todo abajo (se puede volver a adjuntar).
 */
async function storeFiles(files, { folder, uploadedBy, createRecord }) {
  const warnings = [];
  for (const file of files || []) {
    try {
      const url = await uploadToR2(file, folder);
      await createRecord({
        file_url: url, file_key: publicFileKey(url), file_name: file.originalname, mime_type: file.mimetype, size_bytes: file.size, uploaded_by: uploadedBy,
      });
    } catch (error) {
      console.error(`[billing-docs] No se pudo guardar el archivo "${file.originalname}": ${error.message}`);
      warnings.push(`No se pudo subir "${file.originalname}": volvé a adjuntarlo.`);
    }
  }
  return warnings;
}

/** Borra de R2 sin tirar: el registro ya se resolvió, un archivo huérfano no justifica un error. */
const removeStoredFile = (url) => (url ? deleteFromR2(url).catch(() => {}) : Promise.resolve());

module.exports = {
  compareCommercialTerms, commercialTermsOf, orderInclude, serializePurchaseOrder, serializeSuretyBond, serializeBillingFile, reloadPurchaseOrder, loadBudgetBillingDocs, purchaseOrderSummaries, storeFiles, removeStoredFile, publicFileKey, toNum,
};
