"use strict";
// Elimina una PayrollEntry en borrador revirtiendo todo lo que `generate` dejó imputado (ver
// PLAN_BAJA_QUINCENA_V2.md §1.1). La usan tres flujos: confirmar un egreso con un borrador que lo
// bloquea, `generate` descartando el borrador obsoleto de un empleado egresado, y el botón manual
// de Quincenas.
const db = require("../models");
const { recordAudit } = require("./auditLogService");
const { round2 } = require("../helpers/payrollCalculations");
const { findTerminationOfEntry } = require("./finalPayrollService");

class PayrollEntryDiscardError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "PayrollEntryDiscardError";
    this.status = status;
  }
}

const formatPeriodLabel = (period) => {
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

  // Unificar las instancias del préstamo antes de tocar el saldo: una misma entry puede traer
  // varias cuotas del mismo préstamo (atrasadas, o las dos cuotas del mes de un mensualizado), y
  // sin esto cada `update` del remaining_balance pisaría al anterior.
  const loansById = new Map();
  const restoredByLoan = new Map();
  for (const inst of installments) {
    if (!loansById.has(inst.loan_id)) loansById.set(inst.loan_id, inst.loan);
    if (inst.status === "deducted") {
      restoredByLoan.set(inst.loan_id, round2((restoredByLoan.get(inst.loan_id) || 0) + Number(inst.principal_amount)));
    }
  }

  let revertedInstallments = 0;
  for (const inst of installments) {
    const wasDeducted = inst.status === "deducted";
    await inst.update(
      {
        payroll_entry_id: null,
        deducted_at: null,
        loan_payment_id: null,
        status: wasDeducted ? "scheduled" : inst.status,
      },
      { transaction }
    );
    if (wasDeducted) revertedInstallments += 1;
  }

  for (const [loanId, restored] of restoredByLoan) {
    const loan = loansById.get(loanId);
    if (loan.status === "cancelled") continue;
    const newBalance = round2(Number(loan.remaining_balance) + restored);
    const nextStatus = loan.status === "completed" && newBalance > 0 ? "active" : loan.status;
    await loan.update({ remaining_balance: newBalance, status: nextStatus }, { transaction });
  }

  // Va después de desvincular las cuotas: LoanInstallment.loan_payment_id es la FK que las ata.
  await db.LoanPayment.destroy({ where: { payroll_entry_id: entry.id }, transaction });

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
        restored_loans: restoredByLoan.size,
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
