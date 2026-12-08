"use strict";
// Cuotas flexibles de préstamos de cuota fija (PLAN_CUOTAS_FLEXIBLES_PRESTAMOS.md, FLOWS.md §92).
//
// En una liquidación se puede descontar menos que la cuota (o nada). Lo no cobrado queda en la
// cuota de origen (`partial`/`deferred` + `carried_amount`) y forma la **cola de saldos
// postergados**: cuotas `kind: 'carryover'` al final del plan, del mismo valor que la regular.
// La cola no se parcha: se rearma entera con `rebuildCarryover`, la ÚNICA función que la escribe.
const { Op } = require("sequelize");
const db = require("../models");
const { recordAudit } = require("./auditLogService");
const { findDueLoanInstallments } = require("./loanInstallmentDue");
const { quincenaIndex } = require("./loanAmortizationService");
const { round2, computeNetAmount, sumAdjustments } = require("../helpers/payrollCalculations");
const { todayArgentina } = require("./sacService");

/** Error con el status HTTP que el controller tiene que devolver. */
class LoanCarryoverError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "LoanCarryoverError";
    this.status = status;
  }
}

const OVERCOLLECTED_MESSAGE =
  "No se puede hacer este cambio: parte de ese saldo postergado ya se cobró en una liquidación posterior. " +
  "Primero deshacé el descuento de esa liquidación.";

// Estados que una liquidación puede dejar en una cuota y que se revierten al rehacerla o descartarla.
const REVERTIBLE_STATUSES = ["deducted", "partial", "deferred"];

// Cómo queda una cuota que ninguna liquidación tocó.
const UNTOUCHED_FIELDS = {
  status: "scheduled",
  payroll_entry_id: null,
  deducted_at: null,
  loan_payment_id: null,
  paid_amount: null,
  paid_principal_amount: null,
  paid_interest_amount: null,
  carried_amount: null,
  adjustment_reason: null,
  adjusted_by: null,
  adjusted_at: null,
};

// Las cuentas se hacen en centavos enteros: la cola se suma y se corta muchas veces.
const toCents = (n) => Math.round(Number(n || 0) * 100);
const fromCents = (c) => c / 100;

const moneyFormat = new Intl.NumberFormat("es-AR", { useGrouping: "always", maximumFractionDigits: 2 });
const formatMoney = (amount, currency) => `${currency === "USD" ? "USD " : "$"}${moneyFormat.format(Number(amount))}`;

const installmentLabel = (loan, installment) =>
  installment.kind === "carryover"
    ? `Saldo postergado (cuota ${installment.installment_number})`
    : `Cuota ${installment.installment_number}/${loan.num_installments}`;

/**
 * Nota del LoanPayment de una cuota. En USD la cotización va SIEMPRE al final: `payPeriodController#close`
 * la reemplaza por la definitiva.
 */
function buildPaymentNotes({ loan, installment, paidAmount, usdRate = null }) {
  const label = installmentLabel(loan, installment);
  const isUsd = loan.currency === "USD";
  const total = Number(installment.total_amount);
  const rate = isUsd ? ` (Cot: $${usdRate})` : "";

  if (toCents(paidAmount) < toCents(total)) {
    const rest = fromCents(toCents(total) - toCents(paidAmount));
    return `${label} — pago parcial ${formatMoney(paidAmount, loan.currency)} de ${formatMoney(total, loan.currency)}; ` +
      `${formatMoney(rest, loan.currency)} a saldos postergados${rate}`;
  }
  return isUsd ? `${label} — USD ${installment.total_amount}${rate}` : label;
}

/** Cuánto descuenta esta cuota en la liquidación que la tiene (en la moneda del préstamo). */
function installmentDeductionAmount(installment) {
  if (installment.status === "scheduled") return Number(installment.total_amount);
  if (installment.status === "deferred") return 0;
  return Number(installment.paid_amount ?? installment.total_amount);
}

/**
 * Imputa un pago a una cuota: primero el interés, después el capital. Puro.
 * @param {{total_amount: *, interest_amount: *}} installment
 * @param {number} amount - entre 0 y el total de la cuota
 * @returns {{ paidInterest: number, paidPrincipal: number, carriedInterest: number, carriedPrincipal: number }}
 */
function splitPayment(installment, amount) {
  const total = toCents(installment.total_amount);
  const interest = toCents(installment.interest_amount);
  const paid = toCents(amount);
  if (paid < 0 || paid > total) throw new LoanCarryoverError("El importe a descontar está fuera del rango de la cuota.");

  const paidInterest = Math.min(paid, interest);
  const paidPrincipal = paid - paidInterest;
  return {
    paidInterest: fromCents(paidInterest),
    paidPrincipal: fromCents(paidPrincipal),
    carriedInterest: fromCents(interest - paidInterest),
    carriedPrincipal: fromCents(total - interest - paidPrincipal),
  };
}

const isPendingCarryover = (i) => i.kind === "carryover" && i.status === "scheduled" && !i.payroll_entry_id;
const dueIndexOf = (i) => quincenaIndex(i.due_year, i.due_month, i.due_period_type);

/**
 * Quincenas (como `quincenaIndex`) de las cuotas de la cola: arranca en la siguiente a la última
 * cuota existente y a `notBeforeIndex`, y avanza según la frecuencia del préstamo.
 */
function* queueDueIndexes({ loan, lastDueIndex, half, notBeforeIndex }) {
  const floor = notBeforeIndex ?? -1;
  if (loan.installment_frequency === "biweekly") {
    for (let index = Math.max(lastDueIndex, floor) + 1; ; index += 1) yield index;
  }
  // Mensual: un mes por cuota, siempre en la misma quincena.
  const halfBit = half === "second_half" ? 1 : 0;
  let month = Math.floor(lastDueIndex / 2) + 1;
  while (month * 2 + halfBit <= floor) month += 1;
  for (; ; month += 1) yield month * 2 + halfBit;
}

const timeOf = (value) => (value ? new Date(value).getTime() : 0);
// Intereses de cuota fija vigentes (los de préstamos a discreción suman al saldo, no a la cola).
const isQueueInterest = (a) => a.status !== "cancelled" && a.base_type !== "remaining_balance";

/**
 * Tramos de la cola en orden cronológico, ya descontado lo que cobraron las cuotas de la cola. Puro.
 * Cada tramo es lo que mandó una cuota del plan o un interés aplicado; `collected` dice cuánto de
 * ese tramo ya se cobró.
 * @throws {LoanCarryoverError} si la cola ya cobró más de lo que se le mandó
 */
function queueChunks({ installments, interestApplications = [] }) {
  const chunks = [
    ...installments
      .filter((i) => i.kind !== "carryover" && (i.status === "partial" || i.status === "deferred"))
      .map((i) => ({
        at: timeOf(i.adjusted_at),
        order: [0, i.installment_number],
        interest: toCents(i.interest_amount) - toCents(i.paid_interest_amount),
        principal: toCents(i.principal_amount) - toCents(i.paid_principal_amount),
        collected: 0,
      })),
    ...interestApplications.filter(isQueueInterest).map((a) => ({
      at: timeOf(a.createdAt || a.created_at),
      order: [1, a.id],
      applicationId: a.id,
      interest: toCents(a.interest_amount),
      principal: 0,
      collected: 0,
    })),
  ].sort((x, y) => x.at - y.at || x.order[0] - y.order[0] || x.order[1] - y.order[1]);

  const carryover = installments.filter((i) => i.kind === "carryover" && !isPendingCarryover(i));
  for (const [part, column] of [["interest", "paid_interest_amount"], ["principal", "paid_principal_amount"]]) {
    let collected = carryover.reduce((sum, i) => sum + toCents(i[column]), 0);
    for (const chunk of chunks) {
      const taken = Math.min(chunk[part], collected);
      chunk[part] -= taken;
      chunk.collected += taken;
      collected -= taken;
    }
    if (collected > 0) throw new LoanCarryoverError(OVERCOLLECTED_MESSAGE);
  }
  return chunks;
}

/**
 * La cola de saldos postergados que corresponde al estado actual de las cuotas. Puro.
 *
 * Cola = lo que mandaron las cuotas del plan (`carried_amount`) + los intereses aplicados − lo ya
 * cobrado por cuotas de la cola. Se corta en cuotas del valor de la regular (la última puede ser
 * menor), cada una con su parte de interés y de capital en el orden en que se generaron.
 *
 * @param {object} params
 * @param {object} params.loan - `id`, `installment_amount`, `installment_frequency`
 * @param {Array} params.installments - todas las cuotas del préstamo (las pendientes de la cola se ignoran)
 * @param {Array} [params.interestApplications] - intereses aplicados al préstamo
 * @param {number|null} [params.notBeforeIndex] - quincena (`quincenaIndex`) de la última liquidación
 *   que tocó el préstamo: la cola no puede vencer en ella ni antes.
 * @returns {Array<object>} registros listos para `LoanInstallment.bulkCreate`
 * @throws {LoanCarryoverError} si la cola ya cobró más de lo que se le mandó
 */
function buildCarryoverQueue({ loan, installments, interestApplications = [], notBeforeIndex = null }) {
  const kept = installments
    .filter((i) => !isPendingCarryover(i))
    .sort((a, b) => a.installment_number - b.installment_number);
  const planned = kept.filter((i) => i.kind !== "carryover");
  const chunks = queueChunks({ installments, interestApplications });

  let pendingPrincipal = chunks.reduce((sum, c) => sum + c.principal, 0);
  let pending = pendingPrincipal + chunks.reduce((sum, c) => sum + c.interest, 0);
  if (pending === 0) return [];

  const cap = toCents(loan.installment_amount) || toCents(planned[0].total_amount);
  const dueIndexes = queueDueIndexes({
    loan,
    lastDueIndex: Math.max(...kept.map(dueIndexOf)),
    half: planned[planned.length - 1].due_period_type,
    notBeforeIndex,
  });
  let number = kept[kept.length - 1].installment_number;

  const records = [];
  while (pending > 0) {
    let room = cap;
    let interest = 0;
    let principal = 0;
    for (const chunk of chunks) {
      const takenInterest = Math.min(chunk.interest, room);
      chunk.interest -= takenInterest;
      room -= takenInterest;
      const takenPrincipal = Math.min(chunk.principal, room);
      chunk.principal -= takenPrincipal;
      room -= takenPrincipal;
      interest += takenInterest;
      principal += takenPrincipal;
    }
    pending -= interest + principal;
    pendingPrincipal -= principal;
    number += 1;
    const index = dueIndexes.next().value;

    records.push({
      loan_id: loan.id,
      installment_number: number,
      kind: "carryover",
      status: "scheduled",
      due_year: Math.floor(index / 24),
      due_month: Math.floor((index % 24) / 2) + 1,
      due_period_type: index % 2 ? "second_half" : "first_half",
      principal_amount: fromCents(principal),
      interest_amount: fromCents(interest),
      total_amount: fromCents(principal + interest),
      remaining_principal_after: fromCents(pendingPrincipal),
    });
  }
  return records;
}

/**
 * Rearma la cola de saldos postergados de un préstamo. Única puerta de escritura de la cola: borra
 * las cuotas de la cola todavía no cobradas y crea las que da `buildCarryoverQueue`.
 */
async function rebuildCarryover(loan, { transaction } = {}) {
  if (loan.status === "cancelled") return [];

  const installments = await db.LoanInstallment.findAll({
    where: { loan_id: loan.id },
    include: [{
      model: db.PayrollEntry,
      as: "payrollEntry",
      attributes: ["id"],
      include: [{ model: db.PayPeriod, as: "payPeriod", attributes: ["id", "year", "month", "type"] }],
    }],
    transaction,
  });

  const periodIndexes = installments
    .map((i) => i.payrollEntry?.payPeriod)
    .filter((p) => p && (p.type === "first_half" || p.type === "second_half"))
    .map((p) => quincenaIndex(p.year, p.month, p.type));

  const interestApplications = await db.LoanInterestApplication.findAll({ where: { loan_id: loan.id }, transaction });

  const records = buildCarryoverQueue({
    loan,
    installments,
    interestApplications,
    notBeforeIndex: periodIndexes.length > 0 ? Math.max(...periodIndexes) : null,
  });

  await db.LoanInstallment.destroy({
    where: { loan_id: loan.id, kind: "carryover", status: "scheduled", payroll_entry_id: null },
    transaction,
  });
  return records.length > 0 ? db.LoanInstallment.bulkCreate(records, { transaction }) : [];
}

/**
 * Cómo está el calendario pendiente de un préstamo: las cuotas de la cola, cuánto suman y en qué
 * quincena vence la última cuota (del plan o de la cola).
 */
async function pendingSchedule(loanId, { transaction } = {}) {
  const rows = await db.LoanInstallment.findAll({
    where: { loan_id: loanId, status: "scheduled" },
    order: [["installment_number", "ASC"]],
    transaction,
  });
  const queue = rows.filter((i) => i.kind === "carryover").map((i) => ({
    installment_number: i.installment_number,
    due_year: i.due_year,
    due_month: i.due_month,
    due_period_type: i.due_period_type,
    total_amount: Number(i.total_amount),
  }));
  const last = rows.reduce((max, i) => (!max || dueIndexOf(i) > dueIndexOf(max) ? i : max), null);
  return {
    queue,
    pending_count: rows.length,
    deferred_balance: fromCents(queue.reduce((sum, i) => sum + toCents(i.total_amount), 0)),
    last_due: last && { due_year: last.due_year, due_month: last.due_month, due_period_type: last.due_period_type },
  };
}

/**
 * Aplica interés a un préstamo de cuota fija: un % sobre lo postergado pendiente o un monto fijo.
 * Se suma a la cola como interés; no toca el capital ni las cuotas del plan. Corre en la
 * transacción del caller (la vista previa es esto mismo con rollback).
 */
async function applyCarryoverInterest({ loan, baseType, ratePercent, amount, notes, userId, transaction }) {
  if (!["deferred_balance", "fixed_amount"].includes(baseType)) {
    throw new LoanCarryoverError("En un préstamo de cuota fija el interés es un porcentaje sobre lo postergado o un monto fijo.");
  }
  const { deferred_balance: base } = await pendingSchedule(loan.id, { transaction });

  let rate = null;
  let interest;
  if (baseType === "deferred_balance") {
    rate = Number(ratePercent);
    if (!(rate > 0 && rate <= 100)) throw new LoanCarryoverError("La tasa tiene que ser mayor a 0 y hasta 100.");
    if (base <= 0) {
      throw new LoanCarryoverError("El préstamo no tiene saldos postergados sobre los que calcular el interés.");
    }
    interest = round2((base * rate) / 100);
  } else {
    interest = round2(Number(amount));
  }
  if (!(interest > 0 && interest < 1e9)) throw new LoanCarryoverError("El interés tiene que ser mayor a cero.");

  const application = await db.LoanInterestApplication.create({
    loan_id: loan.id,
    applied_by: userId,
    applied_at: todayArgentina(),
    base_type: baseType,
    rate_percent_used: rate,
    capital_before: base,
    interest_amount: interest,
    capital_after: round2(base + interest),
    notes,
  }, { transaction });

  await rebuildCarryover(loan, { transaction });
  await recordAudit({
    entityType: "Loan",
    entityId: loan.id,
    action: "update",
    fieldChanged: "carryover_interest",
    previousValue: base,
    newValue: round2(base + interest),
    amount: interest,
    context: { employee_id: loan.employee_id, base_type: baseType, rate_percent: rate },
    userId,
  }, transaction);

  return { application, base, interest_amount: interest, ...(await pendingSchedule(loan.id, { transaction })) };
}

/** Anula (sin borrar) un interés de cuota fija mientras no se haya empezado a cobrar. */
async function cancelCarryoverInterest({ loan, application, reason, userId, transaction }) {
  const installments = await db.LoanInstallment.findAll({ where: { loan_id: loan.id }, transaction });
  const interestApplications = await db.LoanInterestApplication.findAll({ where: { loan_id: loan.id }, transaction });
  const chunk = queueChunks({ installments, interestApplications }).find((c) => c.applicationId === application.id);
  if (!chunk || chunk.collected > 0) {
    throw new LoanCarryoverError("No se puede anular: ese interés ya se empezó a cobrar.");
  }

  await application.update(
    { status: "cancelled", cancelled_by: userId, cancelled_at: new Date(), cancellation_reason: reason },
    { transaction }
  );
  await rebuildCarryover(loan, { transaction });
  await refreshLoanStatus(loan, { transaction });
  await recordAudit({
    entityType: "Loan",
    entityId: loan.id,
    action: "update",
    fieldChanged: "carryover_interest_cancelled",
    previousValue: application.interest_amount,
    newValue: 0,
    amount: application.interest_amount,
    context: { employee_id: loan.employee_id, application_id: application.id, reason },
    userId,
  }, transaction);
}

/** Un préstamo está completo cuando no le quedan cuotas pendientes (no al llegar a la N° `num_installments`). */
async function refreshLoanStatus(loan, { transaction } = {}) {
  if (!["active", "completed"].includes(loan.status)) return;
  const pending = await db.LoanInstallment.count({ where: { loan_id: loan.id, status: "scheduled" }, transaction });
  const status = pending > 0 ? "active" : "completed";
  if (status !== loan.status) await loan.update({ status }, { transaction });
}

/**
 * Deja como no tocadas las cuotas que una liquidación cobró, cobró en parte o postergó, y le
 * devuelve al préstamo el capital cobrado. No borra los LoanPayment ni rearma la cola: eso es del
 * caller, en la misma transacción.
 * @param {object} loan
 * @param {Array} installments - cuotas de ESE préstamo vinculadas a la liquidación
 * @returns {Promise<number>} cuántas cuotas se revirtieron
 */
async function revertLoanInstallments(loan, installments, { transaction } = {}) {
  const revertible = installments.filter((i) => REVERTIBLE_STATUSES.includes(i.status));
  if (revertible.length === 0) return 0;

  const restored = revertible.reduce(
    (sum, i) => sum + toCents(i.paid_principal_amount ?? (i.status === "deducted" ? i.principal_amount : 0)),
    0
  );
  for (const installment of revertible) {
    await installment.update(UNTOUCHED_FIELDS, { transaction });
  }

  if (loan.status !== "cancelled") {
    await loan.update(
      {
        remaining_balance: fromCents(toCents(loan.remaining_balance) + restored),
        status: loan.status === "completed" ? "active" : loan.status,
      },
      { transaction }
    );
  }
  return revertible.length;
}

/**
 * `loan_installments_deducted` y neto de una liquidación a partir de los LoanPayment de cuotas que
 * tiene. La usan el cambio de cuota y el cierre de la quincena (cotización USD definitiva).
 */
async function recalculateEntryLoanDeduction(entryId, transaction) {
  const entry = await db.PayrollEntry.findByPk(entryId, { transaction });
  if (!entry) return null;

  const payments = await db.LoanPayment.findAll({
    where: { payroll_entry_id: entryId, loan_installment_id: { [Op.ne]: null } },
    transaction,
  });
  const loan_installments_deducted = round2(
    payments.reduce((sum, p) => sum + (p.amount_ars != null ? Number(p.amount_ars) : Number(p.amount)), 0)
  );

  const adjustments = await db.PayrollAdjustment.findAll({ where: { payroll_entry_id: entryId }, transaction });
  const { deds, deposits } = sumAdjustments(adjustments);
  const net_amount = computeNetAmount({
    gross_amount: entry.gross_amount,
    deds,
    deposits,
    advances_deducted: entry.advances_deducted,
    loan_installments_deducted,
  });

  await entry.update({ loan_installments_deducted, net_amount }, { transaction });
  return entry;
}

/**
 * Fija cuánto descuenta una liquidación de un préstamo. Primero deshace lo que esa liquidación ya
 * había hecho con él y después imputa `amount` a las cuotas que vencen, de la más vieja a la más
 * nueva. Con `amount` = total que vence, queda como si nunca se hubiera tocado.
 * Corre dentro de la transacción del caller; no valida el estado de la liquidación ni de la quincena.
 *
 * @param {object} params
 * @param {object} params.entry - PayrollEntry
 * @param {object} params.period - su PayPeriod
 * @param {object} params.loan - Loan `fixed_installments` del mismo empleado
 * @param {number} params.amount - en la moneda del préstamo
 * @param {string} [params.reason] - obligatorio si `amount` es menor al total que vence
 * @param {number} [params.userId]
 * @param {number|null} [params.usdRate] - cotización de la quincena, para un préstamo en dólares
 * @param {object} params.transaction
 */
async function applyLoanDeduction({ entry, period, loan, amount, reason, userId, usdRate = null, transaction, requireReason = true }) {
  const linked = await db.LoanInstallment.findAll({
    where: { loan_id: loan.id, payroll_entry_id: entry.id },
    transaction,
  });
  if (linked.some((i) => i.status === "prepaid")) {
    throw new LoanCarryoverError("Esta liquidación canceló el préstamo; sus cuotas no se pueden cambiar.");
  }
  const previousPaid = linked.reduce((sum, i) => sum + toCents(installmentDeductionAmount(i)), 0);

  await revertLoanInstallments(loan, linked, { transaction });
  await db.LoanPayment.destroy({
    where: { payroll_entry_id: entry.id, loan_id: loan.id, loan_installment_id: { [Op.ne]: null } },
    transaction,
  });

  // Las cuotas de la cola que quedaron pendientes vencen después de esta quincena (ver
  // `notBeforeIndex`), así que acá no entra nada que haya generado la decisión que se está rehaciendo.
  const due = (await findDueLoanInstallments({
    employeeId: entry.employee_id, period, existingEntryId: entry.id, transaction,
  })).filter((i) => i.loan_id === loan.id);
  if (due.length === 0) {
    throw new LoanCarryoverError("Este préstamo no tiene ninguna cuota para descontar en esta liquidación.");
  }

  const totalDue = due.reduce((sum, i) => sum + toCents(i.total_amount), 0);
  let left = toCents(amount);
  if (left < 0 || left > totalDue) {
    throw new LoanCarryoverError(`El importe tiene que estar entre 0 y ${formatMoney(fromCents(totalDue), loan.currency)}.`);
  }
  if (left < totalDue && !reason && requireReason) {
    throw new LoanCarryoverError("Indicá el motivo por el que se descuenta menos que la cuota.");
  }
  const isUsd = loan.currency === "USD";
  if (isUsd && left > 0 && !(Number(usdRate) > 0)) {
    throw new LoanCarryoverError("No se pudo obtener la cotización del dólar; cargala a mano desde el detalle de la quincena.");
  }

  let paidPrincipal = 0;
  for (const installment of due) {
    const total = toCents(installment.total_amount);
    const paid = Math.min(left, total);
    left -= paid;
    const split = splitPayment(installment, fromCents(paid));

    let payment = null;
    if (paid > 0) {
      payment = await db.LoanPayment.create({
        loan_id: loan.id,
        loan_installment_id: installment.id,
        payroll_entry_id: entry.id,
        amount: fromCents(paid),
        exchange_rate: isUsd ? Number(usdRate) : null,
        amount_ars: isUsd ? round2(fromCents(paid) * Number(usdRate)) : null,
        date: period.end_date,
        notes: buildPaymentNotes({ loan, installment, paidAmount: fromCents(paid), usdRate }),
        created_by: userId,
        updated_by: userId,
      }, { transaction });
    }

    const short = paid < total;
    await installment.update({
      status: !short ? "deducted" : paid > 0 ? "partial" : "deferred",
      payroll_entry_id: entry.id,
      deducted_at: paid > 0 ? period.end_date : null,
      loan_payment_id: payment ? payment.id : null,
      paid_amount: fromCents(paid),
      paid_principal_amount: split.paidPrincipal,
      paid_interest_amount: split.paidInterest,
      carried_amount: short ? fromCents(total - paid) : null,
      adjustment_reason: short ? reason : null,
      adjusted_by: short ? userId ?? null : null,
      adjusted_at: short ? new Date() : null,
    }, { transaction });
    paidPrincipal += toCents(split.paidPrincipal);
  }

  await loan.update(
    { remaining_balance: fromCents(toCents(loan.remaining_balance) - paidPrincipal), updated_by: userId },
    { transaction }
  );
  await rebuildCarryover(loan, { transaction });
  await refreshLoanStatus(loan, { transaction });
  const updatedEntry = await recalculateEntryLoanDeduction(entry.id, transaction);

  const summary = {
    amount_due: fromCents(totalDue),
    amount_paid: fromCents(toCents(amount)),
    carried: fromCents(totalDue - toCents(amount)),
  };
  await recordAudit({
    entityType: "Loan",
    entityId: loan.id,
    action: "update",
    fieldChanged: "loan_deduction",
    previousValue: fromCents(previousPaid),
    newValue: summary.amount_paid,
    amount: summary.amount_paid,
    context: {
      employee_id: loan.employee_id,
      payroll_entry_id: entry.id,
      pay_period_id: period.id,
      ...summary,
      reason: reason || null,
    },
    userId,
  }, transaction);

  return { ...summary, entry: updatedEntry, ...(await pendingSchedule(loan.id, { transaction })) };
}

module.exports = {
  LoanCarryoverError,
  splitPayment,
  buildCarryoverQueue,
  queueChunks,
  rebuildCarryover,
  applyLoanDeduction,
  applyCarryoverInterest,
  cancelCarryoverInterest,
  pendingSchedule,
  revertLoanInstallments,
  refreshLoanStatus,
  recalculateEntryLoanDeduction,
  installmentDeductionAmount,
  buildPaymentNotes,
};
