const { LoanPayment, Loan, PayrollAdjustment, PayrollEntry, PayPeriod } = require('../models');
const sequelize = require('../config/sequelize');
const { recordAudit } = require('../services/auditLogService');
const { round2, computeNetAmount, sumAdjustments } = require('../helpers/payrollCalculations');

const loanPaymentController = {
  // POST /api/loan-payments
  create: async (req, res) => {
    const transaction = await sequelize.transaction();
    try {
      const { loan_id, payroll_entry_id, amount, exchange_rate, amount_ars: amountArsInput, date, notes } = req.body;

      if (!loan_id || !amount || !date) {
        await transaction.rollback();
        return res.status(400).json({ message: 'Missing required fields' });
      }

      const loan = await Loan.findByPk(loan_id, { transaction });
      if (!loan) {
        await transaction.rollback();
        return res.status(404).json({ message: 'Loan not found' });
      }

      // Los préstamos nunca se descuentan del aguinaldo (PLAN_SAC.md §8).
      if (payroll_entry_id) {
        const targetEntry = await PayrollEntry.findByPk(payroll_entry_id, {
          include: [{ model: PayPeriod, as: 'payPeriod', attributes: ['id', 'type'] }],
          transaction,
        });
        if (targetEntry && targetEntry.payPeriod && targetEntry.payPeriod.type === 'sac') {
          await transaction.rollback();
          return res.status(400).json({ message: 'No se puede descontar un préstamo del aguinaldo (SAC).' });
        }
        if (targetEntry && targetEntry.payPeriod && targetEntry.payPeriod.type === 'final') {
          await transaction.rollback();
          return res.status(400).json({ message: 'Los préstamos de un egreso se descuentan al confirmar la liquidación final, no con un pago manual.' });
        }
      }

      const isUSD = loan.currency === 'USD';

      // For USD loans, exchange_rate is required
      if (isUSD && !exchange_rate) {
        await transaction.rollback();
        return res.status(400).json({ message: 'Exchange rate is required for USD loan payments' });
      }

      if (loan.remaining_balance < amount) {
        await transaction.rollback();
        return res.status(400).json({ message: 'Payment amount exceeds remaining balance' });
      }

      // For USD: amount_ars is normally amount * exchange_rate, but if the caller explicitly
      // provides amount_ars (e.g. the user entered the pesos amount directly), honor that exact
      // value instead of recomputing it — recomputing from a rounded USD amount drifts a few cents.
      // For ARS: amount_ars = null (amount is already in ARS)
      const amount_ars = isUSD ? (amountArsInput != null ? amountArsInput : amount * exchange_rate) : null;

      const payment = await LoanPayment.create({
        loan_id,
        payroll_entry_id,
        amount,
        exchange_rate: isUSD ? exchange_rate : null,
        amount_ars,
        date,
        notes,
        created_by: req.user?.id,
        updated_by: req.user?.id
      }, { transaction });

      // Update Loan Balance
      const newBalance = loan.remaining_balance - amount;
      const newStatus = newBalance <= 0 ? 'completed' : loan.status;

      await loan.update({
        remaining_balance: newBalance,
        status: newStatus
      }, { transaction });

      // If tied to a payroll entry, create the automatic deduction
      if (payroll_entry_id) {
        // Deduction amount is always in ARS (payroll is in ARS)
        const deductionAmount = isUSD ? amount_ars : amount;
        const label = isUSD
          ? `Préstamo cuota USD ${amount} (Cot: $${exchange_rate})`
          : `Préstamo cuota $${amount}`;

        await PayrollAdjustment.create({
          payroll_entry_id,
          label,
          amount: deductionAmount,
          type: 'deduction',
          is_auto: true,
          created_by: req.user?.id,
          updated_by: req.user?.id
        }, { transaction });

        const entry = await PayrollEntry.findByPk(payroll_entry_id, { transaction });
        if (entry) {
          const { PayrollLine } = require('../models');
          const adjustments = await PayrollAdjustment.findAll({ where: { payroll_entry_id: entry.id }, transaction });
          const { extras, deds, deposits } = sumAdjustments(adjustments);
          
          const lines = await PayrollLine.findAll({ where: { payroll_entry_id: entry.id }, transaction });
          let linesGross = 0;
          if (lines.length > 0) {
            linesGross = lines.reduce((s, l) => s + parseFloat(l.subtotal), 0);
          } else {
            linesGross = parseFloat(entry.regular_amount || 0) + parseFloat(entry.overtime_50_amount || 0) + parseFloat(entry.overtime_100_amount || 0);
          }
          const gross_amount = round2(linesGross + extras);
          const net_amount = computeNetAmount({
            gross_amount,
            deds,
            deposits,
            advances_deducted: entry.advances_deducted,
            loan_installments_deducted: entry.loan_installments_deducted,
          });
          await entry.update({ gross_amount, net_amount }, { transaction });
        }
      }

      await recordAudit({
        entityType: 'LoanPayment',
        entityId: payment.id,
        action: 'create',
        fieldChanged: 'amount',
        newValue: payment.amount,
        amount: payment.amount,
        context: { loan_id, payroll_entry_id: payroll_entry_id || null },
        userId: req.user?.id,
      }, transaction);

      await transaction.commit();
      res.status(201).json(payment);
    } catch (error) {
      await transaction.rollback();
      console.error('Error creating loan payment:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // DELETE /api/loan-payments/:id
  delete: async (req, res) => {
    const transaction = await sequelize.transaction();
    try {
      const { id } = req.params;
      const payment = await LoanPayment.findByPk(id, { transaction });

      if (!payment) {
        await transaction.rollback();
        return res.status(404).json({ message: 'Loan payment not found' });
      }
      // El pago de una cuota no se borra suelto: dejaría la cuota como cobrada, le sumaría al saldo
      // también el interés y la liquidación seguiría mostrando el descuento (FLOWS.md §92).
      if (payment.loan_installment_id) {
        await transaction.rollback();
        return res.status(400).json({
          message: 'No se puede borrar el pago de una cuota. Para deshacerlo, cambiá la cuota en la liquidación o eliminá el borrador.',
        });
      }

      const loan = await Loan.findByPk(payment.loan_id, { transaction });

      // Update loan balance
      const newBalance = Number(loan.remaining_balance) + Number(payment.amount);
      
      await loan.update({
        remaining_balance: newBalance,
        status: 'active' // Always revert to active if a payment is deleted
      }, { transaction });

      // If tied to a payroll entry, we should probably delete the related adjustment 
      // But it's complex to find exactly which one if label changed.
      // Usually, if tied to payroll, the system generated a PayrollAdjustment. 
      // Let's try to delete it based on amount and payroll_entry_id and is_auto
      if (payment.payroll_entry_id) {
        // For USD loans, the adjustment amount was amount_ars; for ARS loans it was amount
        const isUSD = loan.currency === 'USD';
        const adjustmentAmount = isUSD ? payment.amount_ars : payment.amount;

        await PayrollAdjustment.destroy({
          where: {
            payroll_entry_id: payment.payroll_entry_id,
            amount: adjustmentAmount,
            type: 'deduction',
            is_auto: true
          },
          transaction
        });

        const entry = await PayrollEntry.findByPk(payment.payroll_entry_id, { transaction });
        if (entry) {
          const { PayrollLine } = require('../models');
          const adjustments = await PayrollAdjustment.findAll({ where: { payroll_entry_id: entry.id }, transaction });
          const { extras, deds, deposits } = sumAdjustments(adjustments);
          
          const lines = await PayrollLine.findAll({ where: { payroll_entry_id: entry.id }, transaction });
          let linesGross = 0;
          if (lines.length > 0) {
            linesGross = lines.reduce((s, l) => s + parseFloat(l.subtotal), 0);
          } else {
            linesGross = parseFloat(entry.regular_amount || 0) + parseFloat(entry.overtime_50_amount || 0) + parseFloat(entry.overtime_100_amount || 0);
          }
          const gross_amount = round2(linesGross + extras);
          const net_amount = computeNetAmount({
            gross_amount,
            deds,
            deposits,
            advances_deducted: entry.advances_deducted,
            loan_installments_deducted: entry.loan_installments_deducted,
          });
          await entry.update({ gross_amount, net_amount }, { transaction });
        }
      }

      await recordAudit({
        entityType: 'LoanPayment',
        entityId: payment.id,
        action: 'delete',
        fieldChanged: 'amount',
        previousValue: payment.amount,
        amount: payment.amount,
        context: { loan_id: payment.loan_id, payroll_entry_id: payment.payroll_entry_id || null },
        userId: req.user?.id,
      }, transaction);

      await payment.destroy({ transaction });
      await transaction.commit();
      res.status(204).send();
    } catch (error) {
      await transaction.rollback();
      console.error('Error deleting loan payment:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  }
};

module.exports = loanPaymentController;
