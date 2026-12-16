"use strict";
// Elimina una PayrollEntry en borrador revirtiendo todo lo que `generate` dejó imputado (ver
// PLAN_BAJA_QUINCENA_V2.md §1.1). La usan tres flujos: confirmar un egreso con un borrador que lo
// bloquea, `generate` descartando el borrador obsoleto de un empleado egresado, y el botón manual
// de Quincenas.
const db = require("../models");
const { recordAudit } = require("./auditLogService");
const { round2 } = require("../helpers/payrollCalculations");
const { revertLoanInstallments, rebuildCarryover, LoanCarryoverError } = require("./loanCarryover");
const { findTerminationOfEntry } = require("./finalPayrollService");
const { semesterOfMonth, sacLabel } = require("../helpers/sacCalculations");

class PayrollEntryDiscardError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "PayrollEntryDiscardError";
    this.status = status;
  }
}

const formatPeriodLabel = (period) => {
  // El aguinaldo abarca el semestre: se nombra como tal, no por sus fechas.
  if (period.type === "sac") return sacLabel(period.year, semesterOfMonth(period.month));
  const short = (iso) => iso.split("-").slice(1).reverse().join("/");
  return `${short(period.start_date)} – ${short(period.end_date)}`;
};

/**
 * @param {import('../models').PayrollEntry} entry
 * @param {object} opts
 * @param {number} [opts.userId]
 * @param {"termination_confirm"|"payroll_generate_skip"|"manual"} opts.trigger
 * @param {import('sequelize').Transaction} opts.transaction
 * @returns {Promise<{period_label: string, period_status: string, gross_amount: string, net_amount: string,
 *   reverted_installments: number, unlinked_advances: number, had_adjustments: boolean}>}
 */
async function discardDraftEntry(entry, { userId, trigger, transaction } = {}) {
  if (entry.status !== "draft") {
    throw new PayrollEntryDiscardError("Solo se pueden eliminar liquidaciones en borrador.");
  }
  const termination = await findTerminationOfEntry(entry.id, transaction);
  if (termination) {
    throw new PayrollEntryDiscardError(
      "Esta liquidación es la final de un egreso; se descarta desde la pestaña Egreso, no desde Quincenas."
    );
  }

  const period = entry.payPeriod || (await db.PayPeriod.findByPk(entry.pay_period_id, { transaction }));

  // Cuotas de préstamo imputadas a esta entry — cualquier status, no solo "deducted": una cuota
  // que quedara apuntando a una entry borrada sería invisible para `findDueLoanInstallments`
  // (busca por payroll_entry_id: null).
  const installments = await db.LoanInstallment.findAll({
    where: { payroll_entry_id: entry.id },
    include: [{ model: db.Loan, as: "loan" }],
    transaction,
  });

  // Agrupadas por préstamo, con una sola instancia de cada uno: una misma entry puede traer varias
  // cuotas del mismo préstamo (atrasadas, o las dos cuotas del mes de un mensualizado) y con
  // instancias separadas cada `update` del saldo pisaría al anterior.
  const byLoan = new Map();
  for (const inst of installments) {
    if (!byLoan.has(inst.loan_id)) byLoan.set(inst.loan_id, { loan: inst.loan, installments: [] });
    byLoan.get(inst.loan_id).installments.push(inst);
  }

  // Cobradas, parciales y postergadas vuelven a pendientes; cualquier otra solo se desvincula.
  let revertedInstallments = 0;
  const revertedLoans = [];
  for (const { loan, installments: loanInstallments } of byLoan.values()) {
    const others = loanInstallments.filter((i) => !["deducted", "partial", "deferred"].includes(i.status));
    for (const inst of others) {
      await inst.update({ payroll_entry_id: null, deducted_at: null, loan_payment_id: null }, { transaction });
    }
    const reverted = await revertLoanInstallments(loan, loanInstallments, { transaction });
    if (reverted > 0) revertedLoans.push(loan);
    revertedInstallments += reverted;
  }

  // Pagos cargados a mano en esta liquidación (préstamos a discreción, POST /loan-payments): al
  // borrarlos hay que devolver el saldo, porque el descuento nunca llega a hacerse.
  const manualPayments = await db.LoanPayment.findAll({
    where: { payroll_entry_id: entry.id, loan_installment_id: null },
    transaction,
  });
  const manualByLoan = new Map();
  for (const payment of manualPayments) {
    manualByLoan.set(payment.loan_id, round2((manualByLoan.get(payment.loan_id) || 0) + Number(payment.amount)));
  }
  for (const [loanId, amount] of manualByLoan) {
    // La misma instancia si también tenía cuotas: con otra, un `update` del saldo pisaría al anterior.
    const loan = byLoan.get(loanId)?.loan || (await db.Loan.findByPk(loanId, { transaction }));
    if (loan.status === "cancelled") continue;
    await loan.update(
      {
        remaining_balance: round2(Number(loan.remaining_balance) + amount),
        status: loan.status === "completed" ? "active" : loan.status,
      },
      { transaction }
    );
  }

  // Va después de desvincular las cuotas: LoanInstallment.loan_payment_id es la FK que las ata.
  await db.LoanPayment.destroy({ where: { payroll_entry_id: entry.id }, transaction });

  // Lo que esta liquidación había postergado (o cobrado de la cola) cambia los saldos postergados.
  for (const loan of revertedLoans) {
    try {
      await rebuildCarryover(loan, { transaction });
    } catch (error) {
      if (error instanceof LoanCarryoverError) throw new PayrollEntryDiscardError(error.message, error.status);
      throw error;
    }
  }

  // Mismo criterio que discardDraftFinalPayroll (finalPayrollService.js): sin desvincular,
  // computePendingAdvances trataría el adelanto como "ya contabilizado" aunque la entry desaparezca.
  const [unlinkedAdvances] = await db.SalaryAdvance.update(
    { pay_period_id: null },
    { where: { employee_id: entry.employee_id, pay_period_id: entry.pay_period_id }, transaction }
  );

  const adjustmentCount = await db.PayrollAdjustment.count({ where: { payroll_entry_id: entry.id }, transaction });
  await db.PayrollLine.destroy({ where: { payroll_entry_id: entry.id }, transaction });
  await db.PayrollAdjustment.destroy({ where: { payroll_entry_id: entry.id }, transaction });

  await recordAudit(
    {
      entityType: "PayrollEntry",
      entityId: entry.id,
      action: "delete",
      amount: entry.net_amount,
      context: {
        employee_id: entry.employee_id,
        pay_period_id: entry.pay_period_id,
        pay_period_status: period.status,
        gross_amount: entry.gross_amount,
        net_amount: entry.net_amount,
        reverted_installments: revertedInstallments,
        restored_loans: revertedLoans.length,
        reverted_manual_payments: manualPayments.length,
        unlinked_advances: unlinkedAdvances,
        trigger,
      },
      userId,
    },
    transaction
  );

  const summary = {
    period_label: formatPeriodLabel(period),
    period_status: period.status,
    gross_amount: entry.gross_amount,
    net_amount: entry.net_amount,
    reverted_installments: revertedInstallments,
    unlinked_advances: unlinkedAdvances,
    had_adjustments: adjustmentCount > 0,
  };

  await entry.destroy({ transaction });

  return summary;
}

module.exports = { discardDraftEntry, PayrollEntryDiscardError, formatPeriodLabel };
