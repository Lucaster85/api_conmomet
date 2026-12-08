const { PayrollAdjustment, PayrollEntry, PayrollLine, PayPeriod, Loan, Employee, sequelize } = require('../models');
const { recordAudit } = require('../services/auditLogService');
const { applyLoanDeduction, LoanCarryoverError } = require('../services/loanCarryover');
const { resolvePeriodUsdRate } = require('../services/periodUsdRate');
const { round2, computeNetAmount, sumAdjustments } = require('../helpers/payrollCalculations');
const { NON_QUINCENA_TYPES } = require('../helpers/payPeriodTypes');

const ADJUSTMENT_TYPES = ['bonus', 'deduction', 'deposit'];
const invalidTypeMessage = `Tipo de ajuste inválido. Valores permitidos: ${ADJUSTMENT_TYPES.join(', ')}.`;

// Motivo por el que la cuota de préstamo de una liquidación no se puede cambiar, o null.
function loanDeductionBlocker(entry, period) {
  if (entry.status === 'paid') return 'No se puede editar una liquidación ya pagada.';
  if (NON_QUINCENA_TYPES.includes(period.type)) return 'Las cuotas de préstamo solo se cambian en la liquidación de una quincena.';
  if (period.status !== 'open') return 'La quincena está cerrada: la cuota del préstamo ya no se puede cambiar.';
  return null;
}

async function recalculateEntry(payroll_entry_id, transaction) {
  const entry = await PayrollEntry.findByPk(payroll_entry_id, { transaction });
  if (!entry) return;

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

const payrollAdjustmentController = {
  // GET /api/payroll-adjustments?payroll_entry_id=1
  getAll: async (req, res) => {
    try {
      const { payroll_entry_id } = req.query;
      const whereClause = {};
      
      if (payroll_entry_id) {
        whereClause.payroll_entry_id = payroll_entry_id;
      }

      const adjustments = await PayrollAdjustment.findAll({
        where: whereClause,
        order: [['createdAt', 'ASC']]
      });
      res.status(200).json(adjustments);
    } catch (error) {
      console.error('Error fetching payroll adjustments:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // POST /api/payroll-adjustments
  create: async (req, res) => {
    try {
      const { payroll_entry_id, label, amount, type, is_remunerative } = req.body;

      if (!payroll_entry_id || !label || amount === undefined || !type) {
        return res.status(400).json({ message: 'Missing required fields' });
      }
      if (!ADJUSTMENT_TYPES.includes(type)) {
        return res.status(400).json({ message: invalidTypeMessage });
      }

      const entry = await PayrollEntry.findByPk(payroll_entry_id);
      if (!entry) {
        return res.status(404).json({ message: 'Payroll entry not found' });
      }
      if (entry.status === 'paid') {
        return res.status(400).json({ message: 'No se puede editar una liquidación ya pagada.' });
      }

      const adjustment = await PayrollAdjustment.create({
        payroll_entry_id,
        label,
        amount,
        type,
        // Solo los premios pueden ser no remunerativos; el resto siempre queda en true.
        is_remunerative: type === 'bonus' ? is_remunerative !== false : true,
        is_auto: false, // Manual by definition
        created_by: req.user?.id,
        updated_by: req.user?.id
      });

      await recalculateEntry(payroll_entry_id);

      await recordAudit({
        entityType: 'PayrollAdjustment',
        entityId: adjustment.id,
        action: 'create',
        fieldChanged: 'amount',
        newValue: adjustment.amount,
        amount: adjustment.amount,
        context: { payroll_entry_id, label, type, is_remunerative: adjustment.is_remunerative },
        userId: req.user?.id,
      });

      res.status(201).json(adjustment);
    } catch (error) {
      console.error('Error creating payroll adjustment:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // PUT /api/payroll-adjustments/:id
  update: async (req, res) => {
    try {
      const { id } = req.params;
      const { label, amount, type, is_remunerative } = req.body;

      if (type !== undefined && !ADJUSTMENT_TYPES.includes(type)) {
        return res.status(400).json({ message: invalidTypeMessage });
      }

      const adjustment = await PayrollAdjustment.findByPk(id);

      if (!adjustment) {
        return res.status(404).json({ message: 'Adjustment not found' });
      }
      
      if (adjustment.is_auto) {
        return res.status(400).json({ message: 'Cannot manually edit automatic adjustments' });
      }

      const entry = await PayrollEntry.findByPk(adjustment.payroll_entry_id);
      if (entry && entry.status === 'paid') {
        return res.status(400).json({ message: 'No se puede editar una liquidación ya pagada.' });
      }

      const previousAmount = adjustment.amount;
      const previousRemunerative = adjustment.is_remunerative;
      const finalType = type || adjustment.type;

      // Cambiar si un premio integra o no la base del aguinaldo solo se permite con la
      // liquidación en borrador: una confirmada ya alimenta el cálculo del SAC.
      const remunerativeChange = is_remunerative !== undefined && finalType === 'bonus' && Boolean(is_remunerative) !== previousRemunerative;
      if (remunerativeChange && entry && entry.status !== 'draft') {
        return res.status(400).json({ message: 'Solo se puede cambiar si un premio es remunerativo con la liquidación en borrador.' });
      }

      await adjustment.update({
        label: label || adjustment.label,
        amount: amount !== undefined ? amount : adjustment.amount,
        type: finalType,
        // Un ajuste que deja de ser premio vuelve a remunerativo (el campo no aplica).
        is_remunerative: finalType === 'bonus'
          ? (is_remunerative !== undefined ? Boolean(is_remunerative) : adjustment.is_remunerative)
          : true,
        updated_by: req.user?.id
      });

      if (remunerativeChange) {
        await recordAudit({
          entityType: 'PayrollAdjustment',
          entityId: adjustment.id,
          action: 'update',
          fieldChanged: 'is_remunerative',
          previousValue: previousRemunerative,
          newValue: adjustment.is_remunerative,
          context: { payroll_entry_id: adjustment.payroll_entry_id, label: adjustment.label, type: adjustment.type },
          userId: req.user?.id,
        });
      }

      if (amount !== undefined && String(previousAmount) !== String(adjustment.amount)) {
        await recordAudit({
          entityType: 'PayrollAdjustment',
          entityId: adjustment.id,
          action: 'update',
          fieldChanged: 'amount',
          previousValue: previousAmount,
          newValue: adjustment.amount,
          amount: adjustment.amount,
          context: { payroll_entry_id: adjustment.payroll_entry_id, label: adjustment.label, type: adjustment.type },
          userId: req.user?.id,
        });
      }

      await recalculateEntry(adjustment.payroll_entry_id);

      res.status(200).json(adjustment);
    } catch (error) {
      console.error('Error updating payroll adjustment:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // POST /api/payroll-adjustments/bulk-deposits (FLOWS.md §89, Etapa 3)
  // Carga masiva de "Recibo / Depósito" para varias liquidaciones de una misma quincena. Siempre
  // AGREGA un depósito nuevo por liquidación (nunca edita el existente) y es todo-o-nada: si una
  // liquidación no es de la quincena o no está en borrador, no se crea ninguno.
  bulkDeposits: async (req, res) => {
    const { pay_period_id, items } = req.body || {};
    const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';

    if (!pay_period_id) {
      return res.status(400).json({ message: 'Falta la quincena.' });
    }
    if (!label) {
      return res.status(400).json({ message: 'La descripción del depósito es obligatoria.' });
    }
    if (label.length > 150) {
      return res.status(400).json({ message: 'La descripción no puede superar los 150 caracteres.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'No hay depósitos para cargar.' });
    }

    const seen = new Set();
    const normalized = [];
    for (const item of items) {
      const entryId = Number(item?.payroll_entry_id);
      const amount = Number(item?.amount);
      if (!Number.isInteger(entryId) || entryId <= 0) {
        return res.status(400).json({ message: 'Hay un depósito sin liquidación válida.' });
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ message: 'Todos los importes tienen que ser mayores a cero.' });
      }
      if (seen.has(entryId)) {
        return res.status(400).json({ message: 'Hay una liquidación repetida en la carga.' });
      }
      seen.add(entryId);
      normalized.push({ payroll_entry_id: entryId, amount: round2(amount) });
    }

    const t = await sequelize.transaction();
    try {
      // FOR UPDATE solo sobre las liquidaciones (sin include, para no bloquear también Employees): si
      // alguien confirma una en paralelo, espera a que termine la carga. El nombre del empleado se
      // busca solo para el mensaje de error.
      const entries = await PayrollEntry.findAll({
        where: { id: [...seen] },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const byId = new Map(entries.map((e) => [e.id, e]));
      const employeeName = async (e) => {
        const emp = await Employee.findByPk(e.employee_id, { attributes: ['name', 'lastname'], transaction: t });
        return emp ? `${emp.lastname}, ${emp.name}` : `liquidación #${e.id}`;
      };

      for (const { payroll_entry_id } of normalized) {
        const entry = byId.get(payroll_entry_id);
        if (!entry) {
          await t.rollback();
          return res.status(400).json({ message: `La liquidación #${payroll_entry_id} no existe.` });
        }
        if (Number(entry.pay_period_id) !== Number(pay_period_id)) {
          const name = await employeeName(entry);
          await t.rollback();
          return res.status(400).json({ message: `La liquidación de ${name} no es de esta quincena.` });
        }
        if (entry.status !== 'draft') {
          const name = await employeeName(entry);
          await t.rollback();
          return res.status(400).json({ message: `La liquidación de ${name} ya no está en borrador. Recargá la quincena.` });
        }
      }

      let total = 0;
      for (const { payroll_entry_id, amount } of normalized) {
        const adjustment = await PayrollAdjustment.create({
          payroll_entry_id,
          label,
          amount,
          type: 'deposit',
          is_remunerative: true,
          is_auto: false,
          created_by: req.user?.id,
          updated_by: req.user?.id,
        }, { transaction: t });

        await recalculateEntry(payroll_entry_id, t);

        await recordAudit({
          entityType: 'PayrollAdjustment',
          entityId: adjustment.id,
          action: 'create',
          fieldChanged: 'amount',
          newValue: adjustment.amount,
          amount: adjustment.amount,
          context: { payroll_entry_id, label, type: 'deposit', bulk: true },
          userId: req.user?.id,
        }, t);

        total += amount;
      }

      await t.commit();
      res.status(201).json({ created: normalized.length, total: round2(total) });
    } catch (error) {
      if (!t.finished) await t.rollback();
      console.error('Error in bulk payroll deposits:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // POST /api/payroll-adjustments/loan-deduction (FLOWS.md §92)
  // Cuánto se descuenta de un préstamo de cuota fija en esta liquidación: la cuota completa (deshace
  // un cambio), una parte o nada. Lo que no se cobra pasa a los saldos postergados del préstamo.
  loanDeduction: async (req, res) => {
    const { payroll_entry_id, loan_id, amount } = req.body || {};
    // Vista previa: se hace el cambio dentro de la transacción y se deshace.
    const preview = req.body?.preview === true;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    if (!payroll_entry_id || !loan_id) {
      return res.status(400).json({ message: 'Faltan la liquidación o el préstamo.' });
    }
    if (amount === undefined || amount === null || amount === '' || !Number.isFinite(Number(amount)) || Number(amount) < 0) {
      return res.status(400).json({ message: 'El importe a descontar tiene que ser cero o mayor.' });
    }
    if (reason.length > 500) {
      return res.status(400).json({ message: 'El motivo no puede superar los 500 caracteres.' });
    }

    try {
      const entry = await PayrollEntry.findByPk(payroll_entry_id, { include: [{ model: PayPeriod, as: 'payPeriod' }] });
      if (!entry) return res.status(404).json({ message: 'Liquidación no encontrada.' });
      const period = entry.payPeriod;
      const blocker = loanDeductionBlocker(entry, period);
      if (blocker) return res.status(400).json({ message: blocker });

      const loan = await Loan.findByPk(loan_id);
      if (!loan) return res.status(404).json({ message: 'Préstamo no encontrado.' });
      if (loan.employee_id !== entry.employee_id) {
        return res.status(400).json({ message: 'El préstamo no es del empleado de esta liquidación.' });
      }
      if (loan.plan_type !== 'fixed_installments') {
        return res.status(400).json({ message: 'Solo se puede cambiar la cuota de un préstamo de cuota fija.' });
      }
      if (!['active', 'completed'].includes(loan.status)) {
        return res.status(400).json({ message: 'El préstamo no está activo.' });
      }

      // Fuera de la transacción, como en `generate`: la cotización queda guardada en la quincena.
      let usdRate = null;
      if (loan.currency === 'USD' && Number(amount) > 0) {
        usdRate = Number(period.usd_exchange_rate) || null;
        // La vista previa no consulta la API ni guarda nada: el calendario no depende de la cotización.
        if (!usdRate) usdRate = preview ? 1 : (await resolvePeriodUsdRate(period))?.rate || null;
      }

      const transaction = await sequelize.transaction();
      let result;
      let lockedLoan;
      try {
        // Bloqueo de la liquidación y del préstamo: dos cambios simultáneos imputarían dos veces.
        const lockedEntry = await PayrollEntry.findByPk(entry.id, { transaction, lock: transaction.LOCK.UPDATE });
        lockedLoan = await Loan.findByPk(loan.id, { transaction, lock: transaction.LOCK.UPDATE });
        const lockedBlocker = loanDeductionBlocker(lockedEntry, period);
        if (lockedBlocker) throw new LoanCarryoverError(lockedBlocker);

        result = await applyLoanDeduction({
          entry: lockedEntry,
          period,
          loan: lockedLoan,
          amount: round2(Number(amount)),
          reason: reason || null,
          userId: req.user?.id,
          usdRate,
          transaction,
          requireReason: !preview,
        });
        if (preview) await transaction.rollback();
        else await transaction.commit();
      } catch (error) {
        if (!transaction.finished) await transaction.rollback();
        throw error;
      }

      return res.status(200).json({
        data: {
          preview,
          amount_due: result.amount_due,
          amount_paid: result.amount_paid,
          carried: result.carried,
          queue: result.queue,
          deferred_balance: result.deferred_balance,
          last_due: result.last_due,
          pending_count: result.pending_count,
          entry: {
            id: result.entry.id,
            loan_installments_deducted: result.entry.loan_installments_deducted,
            net_amount: result.entry.net_amount,
          },
          loan: { id: lockedLoan.id, status: lockedLoan.status, remaining_balance: lockedLoan.remaining_balance },
        },
      });
    } catch (error) {
      if (error instanceof LoanCarryoverError) return res.status(error.status).json({ message: error.message });
      console.error('Error changing loan deduction:', error);
      return res.status(500).json({ message: 'Internal server error' });
    }
  },

  // DELETE /api/payroll-adjustments/:id
  delete: async (req, res) => {
    try {
      const { id } = req.params;
      const adjustment = await PayrollAdjustment.findByPk(id);

      if (!adjustment) {
        return res.status(404).json({ message: 'Adjustment not found' });
      }

      if (adjustment.is_auto) {
        return res.status(400).json({ message: 'Cannot manually delete automatic adjustments' });
      }

      const entry = await PayrollEntry.findByPk(adjustment.payroll_entry_id);
      if (entry && entry.status === 'paid') {
        return res.status(400).json({ message: 'No se puede editar una liquidación ya pagada.' });
      }

      const payroll_entry_id = adjustment.payroll_entry_id;

      await recordAudit({
        entityType: 'PayrollAdjustment',
        entityId: adjustment.id,
        action: 'delete',
        fieldChanged: 'amount',
        previousValue: adjustment.amount,
        amount: adjustment.amount,
        context: { payroll_entry_id, label: adjustment.label, type: adjustment.type },
        userId: req.user?.id,
      });

      await adjustment.destroy();
      await recalculateEntry(payroll_entry_id);

      res.status(204).send();
    } catch (error) {
      console.error('Error deleting payroll adjustment:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  }
};

module.exports = payrollAdjustmentController;
module.exports.recalculateEntry = recalculateEntry;
