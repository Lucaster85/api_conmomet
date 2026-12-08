const { sendServerError } = require("../helpers/httpErrors");
const { Loan, LoanPayment, LoanInterestApplication, LoanInstallment, LoanChangeAlert, Employee, User, PayrollEntry, PayPeriod } = require('../models');
const sequelize = require('../config/sequelize');
const { Op } = require('sequelize');
const { recordAudit } = require('../services/auditLogService');
const { uploadToR2 } = require('../helpers');
const { round2, buildInstallmentRecords, FREQUENCIES, DEFAULT_FREQUENCY } = require('../services/loanAmortizationService');
const { getMaxLoanAmount } = require('../helpers/systemSettings');
const { findActiveLoan, findLoanChangeBlocker } = require('../helpers/loanValidations');
const { terminationBlockMessage } = require('../services/terminationGuards');
const { executeLoanSettlement, LoanSettlementError } = require('../services/loanSettlement');
const { applyCarryoverInterest, cancelCarryoverInterest, LoanCarryoverError } = require('../services/loanCarryover');

// Snapshot de los términos de cuota fija, para guardar "antes"/"después" en LoanChangeAlert.
const loanTermsSnapshot = (loan) => ({
  amount: loan.amount,
  currency: loan.currency,
  exchange_rate_at_origin: loan.exchange_rate_at_origin,
  num_installments: loan.num_installments,
  monthly_interest_percent: loan.monthly_interest_percent,
  installment_frequency: loan.installment_frequency,
  start_date: loan.start_date,
});

// Moneda del préstamo: ARS por defecto. En USD, el capital, el interés y las cuotas quedan en
// dólares — la cotización de entrega es obligatoria, solo para mostrar el equivalente en pesos
// de origen y comparar contra el tope máximo. El descuento de cada quincena usa su propia
// cotización (exchangeRateService), no esta. Devuelve `{ error }` o los tres campos a persistir.
const resolveLoanCurrency = (currencyInput, exchangeRateInput, amount) => {
  if (currencyInput !== undefined && currencyInput !== null && currencyInput !== '' && !['ARS', 'USD'].includes(currencyInput)) {
    return { error: "La moneda debe ser 'ARS' o 'USD'." };
  }
  const currency = currencyInput === 'USD' ? 'USD' : 'ARS';
  if (currency === 'ARS') {
    return { currency, exchange_rate_at_origin: null, amount_ars_at_origin: null };
  }
  const exchangeRate = Number(exchangeRateInput);
  if (!(exchangeRate > 0)) {
    return { error: 'La cotización de entrega es obligatoria para préstamos en dólares.' };
  }
  return { currency, exchange_rate_at_origin: exchangeRate, amount_ars_at_origin: round2(Number(amount) * exchangeRate) };
};

// Compara el monto (en su equivalente en pesos si es USD) contra el tope configurado, con las
// dos cifras en el mensaje de error cuando difieren.
const checkMaxLoanAmount = (amount, currencyFields, maxLoanAmount) => {
  const amountArs = currencyFields.currency === 'USD'
    ? round2(Number(amount) * currencyFields.exchange_rate_at_origin)
    : Number(amount);
  if (amountArs <= maxLoanAmount) return null;
  return currencyFields.currency === 'USD'
    ? `El monto equivalente en pesos (US$${amount} x $${currencyFields.exchange_rate_at_origin} = $${amountArs}) supera el tope máximo de préstamo permitido ($${maxLoanAmount}).`
    : `El monto supera el tope máximo de préstamo permitido ($${maxLoanAmount}).`;
};

// Frecuencia de cuotas según quien cobra: los mensualizados se liquidan una sola vez al mes
// (2ª quincena), así que su cuota es siempre mensual en 2ª quincena, pidan lo que pidan. Para el
// resto, lo pedido o quincenal por defecto. Devuelve null si el valor pedido es inválido.
const resolveFrequency = (employee, requested) => {
  if (employee?.pay_type === 'monthly') return { frequency: 'monthly', forceSecondHalf: true };
  if (requested === undefined || requested === null || requested === '') {
    return { frequency: DEFAULT_FREQUENCY, forceSecondHalf: false };
  }
  if (!FREQUENCIES.includes(requested)) return null;
  return { frequency: requested, forceSecondHalf: false };
};

// Genera y persiste el plan de cuotas de un préstamo `fixed_installments` — se llama cuando el
// préstamo queda entregado con sus términos definitivos (alta pagada, aprobación pagada o
// "marcar como pagado"). Ver services/loanAmortizationService.js para la fórmula.
const generateAndSaveSchedule = async (loan, { frequency, forceSecondHalf = false, transaction }) => {
  const { installmentAmount, duePeriodType, records } = buildInstallmentRecords({
    loanId: loan.id,
    startDate: loan.start_date,
    amount: loan.amount,
    monthlyInterestPercent: loan.monthly_interest_percent,
    numInstallments: loan.num_installments,
    frequency,
    forceSecondHalf,
  });
  await LoanInstallment.bulkCreate(records, { transaction });
  await loan.update({
    installment_amount: installmentAmount,
    due_period_type: duePeriodType,
    installment_frequency: frequency,
  }, { transaction });
};

// Fecha de hoy 'YYYY-MM-DD' en hora local (no UTC: a la noche en Argentina UTC ya es "mañana").
const todayLocalStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const buildPaymentProof = async (file) => {
  const url = await uploadToR2(file, 'payment-proofs/loans');
  return {
    payment_proof_url: url,
    payment_proof_key: url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, ''),
    payment_proof_name: file.originalname,
  };
};

const buildSignatureProof = async (file) => {
  const url = await uploadToR2(file, 'signatures/loans');
  return {
    signature_url: url,
    signature_key: url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, ''),
    signature_name: file.originalname,
  };
};

const loanController = {
  // GET /api/loans
  getAll: async (req, res) => {
    try {
      const { status, employee_id, q, include_closed } = req.query;
      const whereClause = {};

      if (status) whereClause.status = status;
      else if (include_closed !== 'true') whereClause.status = { [Op.notIn]: ['rejected', 'completed', 'cancelled'] };
      if (employee_id) whereClause.employee_id = employee_id;
      if (q) {
        whereClause[Op.or] = [
          { notes: { [Op.like]: `%${q}%` } },
          { '$employee.name$': { [Op.like]: `%${q}%` } },
          { '$employee.lastname$': { [Op.like]: `%${q}%` } },
        ];
      }

      const loans = await Loan.findAll({
        where: whereClause,
        include: [
          {
            model: Employee,
            as: 'employee',
            attributes: ['id', 'name', 'lastname', 'phone']
          },
          {
            model: User,
            as: 'approvedBy',
            attributes: ['id', 'name', 'lastname']
          }
        ],
        order: [['start_date', 'DESC']]
      });

      const pendingEmployeeIds = [...new Set(loans.filter(l => l.status === 'pending').map(l => l.employee_id))];
      let activeEmployeeIds = new Set();
      if (pendingEmployeeIds.length > 0) {
        const activeLoans = await Loan.findAll({
          where: { employee_id: { [Op.in]: pendingEmployeeIds }, status: { [Op.in]: ['approved', 'active'] } },
          attributes: ['employee_id'],
        });
        activeEmployeeIds = new Set(activeLoans.map(l => l.employee_id));
      }

      // can_change: mismo criterio que findLoanChangeBlocker, en lote para no hacer N+1 queries.
      // Solo aplica a fixed_installments en active/approved.
      const changeableLoanIds = loans
        .filter((l) => l.plan_type === 'fixed_installments' && ['active', 'approved'].includes(l.status))
        .map((l) => l.id);
      let unchangeableLoanIds = new Set();
      if (changeableLoanIds.length > 0) {
        const touchedInstallments = await LoanInstallment.findAll({
          where: {
            loan_id: { [Op.in]: changeableLoanIds },
            [Op.or]: [{ status: { [Op.ne]: 'scheduled' } }, { payroll_entry_id: { [Op.ne]: null } }],
          },
          attributes: ['loan_id'],
        });
        const loansWithPayments = await LoanPayment.findAll({
          where: { loan_id: { [Op.in]: changeableLoanIds } },
          attributes: ['loan_id'],
        });
        const loansWithInterest = await LoanInterestApplication.findAll({
          where: { loan_id: { [Op.in]: changeableLoanIds }, status: 'active' },
          attributes: ['loan_id'],
        });
        unchangeableLoanIds = new Set([
          ...loansWithInterest.map((a) => a.loan_id),
          ...touchedInstallments.map((i) => i.loan_id),
          ...loansWithPayments.map((p) => p.loan_id),
        ]);
      }

      const result = loans.map((loan) => {
        const json = loan.toJSON();
        json.conflict_warning = (json.status === 'pending' && activeEmployeeIds.has(json.employee_id))
          ? 'El empleado ya tiene un préstamo activo o aprobado pendiente de pago'
          : null;
        json.can_change = changeableLoanIds.includes(json.id) && !unchangeableLoanIds.has(json.id);
        return json;
      });

      res.status(200).json(result);
    } catch (error) {
      console.error('Error fetching loans:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // GET /api/loans/:id
  getById: async (req, res) => {
    try {
      const { id } = req.params;
      const loan = await Loan.findByPk(id, {
        include: [
          { model: Employee, as: 'employee', attributes: ['id', 'name', 'lastname', 'phone'] },
          { model: User, as: 'cancelledBy', attributes: ['id', 'name', 'lastname'] },
          {
            model: LoanInstallment,
            as: 'installments',
            separate: true,
            order: [['installment_number', 'ASC']],
            // En qué liquidación está cada cuota: mientras no se pague se muestra "En liquidación".
            include: [{
              model: PayrollEntry,
              as: 'payrollEntry',
              attributes: ['id', 'status'],
              include: [{ model: PayPeriod, as: 'payPeriod', attributes: ['id', 'type', 'month', 'year'] }]
            }],
          },
          {
            model: LoanPayment,
            as: 'payments',
            separate: true,
            order: [['date', 'DESC']],
            include: [
              {
                model: PayrollEntry,
                as: 'payrollEntry',
                attributes: ['id', 'pay_period_id', 'status'],
                include: [{ model: PayPeriod, as: 'payPeriod', attributes: ['id', 'start_date', 'end_date', 'type', 'month', 'year', 'status'] }]
              }
            ]
          },
          {
            model: LoanInterestApplication,
            as: 'interestApplications',
            separate: true,
            order: [['applied_at', 'DESC']],
            include: [
              { model: User, as: 'appliedBy', attributes: ['id', 'name', 'lastname'] },
              { model: User, as: 'cancelledBy', attributes: ['id', 'name', 'lastname'] }
            ]
          }
        ]
      });

      if (!loan) {
        return res.status(404).json({ message: 'Loan not found' });
      }

      res.status(200).json(loan);
    } catch (error) {
      console.error('Error fetching loan:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // POST /api/loans
  // Todo préstamo nuevo se crea SIEMPRE con cuota fija (plan_type forzado del lado del
  // servidor, nunca lee ese campo del body). Moneda ARS por defecto; en USD ver
  // resolveLoanCurrency. El formato "a discreción" queda congelado solo para los préstamos que
  // ya existían antes de este rediseño.
  create: async (req, res) => {
    const t = await sequelize.transaction();
    try {
      const { employee_id, amount, start_date, notes, payment_method, mark_as_paid, num_installments, monthly_interest_percent, installment_frequency, currency, exchange_rate_at_origin } = req.body;

      if (!employee_id || !amount || !start_date) {
        await t.rollback();
        return res.status(400).json({ message: 'Missing required fields' });
      }

      const numInstallments = Number(num_installments);
      if (!Number.isInteger(numInstallments) || numInstallments <= 0) {
        await t.rollback();
        return res.status(400).json({ message: 'La cantidad de cuotas es obligatoria y debe ser un entero mayor a cero.' });
      }
      const monthlyInterestPercent = monthly_interest_percent ? Number(monthly_interest_percent) : 0;

      const employee = await Employee.findByPk(employee_id, { attributes: ['id', 'pay_type'], transaction: t });
      if (!employee) {
        await t.rollback();
        return res.status(404).json({ message: 'Empleado no encontrado.' });
      }
      const blocked = await terminationBlockMessage(employee.id, 'No se le pueden otorgar préstamos.', t);
      if (blocked) {
        await t.rollback();
        return res.status(400).json({ message: blocked });
      }
      const freq = resolveFrequency(employee, installment_frequency);
      if (!freq) {
        await t.rollback();
        return res.status(400).json({ message: "La frecuencia de cuotas debe ser 'monthly' o 'biweekly'." });
      }

      const currencyFields = resolveLoanCurrency(currency, exchange_rate_at_origin, amount);
      if (currencyFields.error) {
        await t.rollback();
        return res.status(400).json({ message: currencyFields.error });
      }

      const maxLoanAmount = await getMaxLoanAmount();
      const maxAmountError = checkMaxLoanAmount(amount, currencyFields, maxLoanAmount);
      if (maxAmountError) {
        await t.rollback();
        return res.status(400).json({ message: maxAmountError });
      }

      const existingActiveLoan = await findActiveLoan(employee_id, { transaction: t });
      if (existingActiveLoan) {
        await t.rollback();
        return res.status(400).json({ message: 'El empleado ya tiene un préstamo activo — no puede tomar otro hasta saldarlo.' });
      }

      const isPaidNow = mark_as_paid === undefined ? true : (mark_as_paid === true || mark_as_paid === 'true');
      const proofFile = req.files?.file?.[0];
      const signatureFile = req.files?.signature?.[0];

      let paymentProofFields = { payment_proof_url: null, payment_proof_key: null, payment_proof_name: null };
      if (proofFile) {
        paymentProofFields = await buildPaymentProof(proofFile);
      }
      let signatureFields = { signature_url: null, signature_key: null, signature_name: null };
      if (isPaidNow && signatureFile) {
        signatureFields = await buildSignatureProof(signatureFile);
      }

      const loan = await Loan.create({
        employee_id,
        plan_type: 'fixed_installments',
        currency: currencyFields.currency,
        exchange_rate_at_origin: currencyFields.exchange_rate_at_origin,
        amount_ars_at_origin: currencyFields.amount_ars_at_origin,
        amount,
        num_installments: numInstallments,
        monthly_interest_percent: monthlyInterestPercent,
        installment_frequency: freq.frequency,
        remaining_balance: amount,
        payment_method,
        start_date,
        status: isPaidNow ? 'active' : 'approved',
        notes,
        approved_by: req.user?.id,
        approved_at: new Date(),
        paid_at: isPaidNow ? new Date() : null,
        paid_by: isPaidNow ? req.user?.id : null,
        ...paymentProofFields,
        ...signatureFields,
        created_by: req.user?.id,
        updated_by: req.user?.id
      }, { transaction: t });

      // Si queda `approved` (todavía no se entregó), el plan se arma recién al marcarlo pagado,
      // con la fecha real de entrega.
      if (isPaidNow) await generateAndSaveSchedule(loan, { ...freq, transaction: t });

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'create',
        fieldChanged: 'amount',
        newValue: loan.amount,
        amount: loan.amount,
        context: { employee_id, currency: currencyFields.currency, exchange_rate_at_origin: currencyFields.exchange_rate_at_origin, num_installments: numInstallments, monthly_interest_percent: monthlyInterestPercent, installment_frequency: freq.frequency },
        userId: req.user?.id,
      }, t);

      await t.commit();
      res.status(201).json(loan);
    } catch (error) {
      await t.rollback();
      console.error('Error creating loan:', error);
      sendServerError(res, error);
    }
  },


  // PUT /api/loans/:id
  // El cambio de status salió de acá: queda cerrado por los endpoints específicos (approve,
  // reject, markAsPaid, settle, reschedule, cancel), cada uno con sus propias validaciones y
  // efectos — este genérico dejaba las cuotas huérfanas si alguien mandaba un status cualquiera.
  update: async (req, res) => {
    try {
      const { id } = req.params;
      const { notes } = req.body;

      const loan = await Loan.findByPk(id);

      if (!loan) {
        return res.status(404).json({ message: 'Loan not found' });
      }

      await loan.update({
        notes: notes !== undefined ? notes : loan.notes,
        updated_by: req.user?.id
      });

      res.status(200).json(loan);
    } catch (error) {
      console.error('Error updating loan:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // DELETE /api/loans/:id
  delete: async (req, res) => {
    try {
      const { id } = req.params;
      const loan = await Loan.findByPk(id, {
        include: [{ model: LoanPayment, as: 'payments' }]
      });

      if (!loan) {
        return res.status(404).json({ message: 'Loan not found' });
      }

      if (loan.status !== 'pending') {
        return res.status(400).json({ message: 'Sólo se pueden eliminar préstamos pendientes de aprobación.' });
      }

      if (loan.payments && loan.payments.length > 0) {
        return res.status(400).json({ message: 'Cannot delete a loan that has payments registered' });
      }

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'delete',
        fieldChanged: 'status',
        previousValue: loan.status,
        amount: loan.remaining_balance,
        context: { employee_id: loan.employee_id },
        userId: req.user?.id,
      });

      await loan.destroy();
      res.status(204).send();
    } catch (error) {
      console.error('Error deleting loan:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // PUT /api/loans/:id/approve
  // El préstamo llega `pending` con `plan_type` ya forzado a `fixed_installments` desde
  // requestLoan (self-service) — acá se cierran los términos definitivos (monto, cuotas,
  // interés) y recién ahí se genera el plan de cuotas, una sola vez.
  approve: async (req, res) => {
    const t = await sequelize.transaction();
    try {
      const { id } = req.params;
      const { amount, payment_method, notes, start_date, mark_as_paid, num_installments, monthly_interest_percent, installment_frequency, currency, exchange_rate_at_origin } = req.body;

      const loan = await Loan.findByPk(id, { transaction: t });
      if (!loan) {
        await t.rollback();
        return res.status(404).json({ message: 'Loan not found' });
      }
      if (loan.status !== 'pending') {
        await t.rollback();
        return res.status(400).json({ message: `No se puede aprobar un préstamo en estado: ${loan.status}` });
      }

      const finalAmount = amount !== undefined && amount !== null && amount !== '' ? amount : loan.amount;

      const numInstallments = Number(
        num_installments !== undefined && num_installments !== null && num_installments !== ''
          ? num_installments
          : loan.requested_num_installments
      );
      if (!Number.isInteger(numInstallments) || numInstallments <= 0) {
        await t.rollback();
        return res.status(400).json({ message: 'La cantidad de cuotas es obligatoria y debe ser un entero mayor a cero.' });
      }
      const monthlyInterestPercent = monthly_interest_percent !== undefined && monthly_interest_percent !== null && monthly_interest_percent !== ''
        ? Number(monthly_interest_percent)
        : 0;

      const employee = await Employee.findByPk(loan.employee_id, { attributes: ['id', 'pay_type'], transaction: t });
      const blocked = await terminationBlockMessage(loan.employee_id, 'No se le pueden aprobar préstamos.', t);
      if (blocked) {
        await t.rollback();
        return res.status(400).json({ message: blocked });
      }
      const freq = resolveFrequency(employee, installment_frequency);
      if (!freq) {
        await t.rollback();
        return res.status(400).json({ message: "La frecuencia de cuotas debe ser 'monthly' o 'biweekly'." });
      }

      const currencyFields = resolveLoanCurrency(currency, exchange_rate_at_origin, finalAmount);
      if (currencyFields.error) {
        await t.rollback();
        return res.status(400).json({ message: currencyFields.error });
      }

      const maxLoanAmount = await getMaxLoanAmount();
      const maxAmountError = checkMaxLoanAmount(finalAmount, currencyFields, maxLoanAmount);
      if (maxAmountError) {
        await t.rollback();
        return res.status(400).json({ message: maxAmountError });
      }

      // El propio préstamo sigue "pending" acá, así que no se matchea a sí mismo — esto solo
      // atrapa el caso de que se le haya aprobado/activado otro préstamo al empleado mientras
      // este pedido esperaba aprobación.
      const existingActiveLoan = await findActiveLoan(loan.employee_id, { transaction: t });
      if (existingActiveLoan) {
        await t.rollback();
        return res.status(400).json({ message: 'El empleado ya tiene un préstamo activo — no se puede aprobar otro hasta que lo salde.' });
      }

      const isPaidNow = mark_as_paid === true || mark_as_paid === 'true';
      const finalPaymentMethod = payment_method || loan.payment_method;
      const proofFile = req.files?.file?.[0];
      const signatureFile = req.files?.signature?.[0];

      const updateData = {
        amount: finalAmount,
        remaining_balance: finalAmount,
        currency: currencyFields.currency,
        exchange_rate_at_origin: currencyFields.exchange_rate_at_origin,
        amount_ars_at_origin: currencyFields.amount_ars_at_origin,
        plan_type: 'fixed_installments',
        num_installments: numInstallments,
        monthly_interest_percent: monthlyInterestPercent,
        installment_frequency: freq.frequency,
        payment_method: finalPaymentMethod,
        notes: notes !== undefined ? notes : loan.notes,
        start_date: start_date || loan.start_date,
        status: isPaidNow ? 'active' : 'approved',
        approved_by: req.user?.id,
        approved_at: new Date(),
        paid_at: isPaidNow ? new Date() : null,
        paid_by: isPaidNow ? req.user?.id : null,
        updated_by: req.user?.id,
      };

      if (isPaidNow && proofFile) {
        Object.assign(updateData, await buildPaymentProof(proofFile));
      }
      if (isPaidNow && signatureFile) {
        Object.assign(updateData, await buildSignatureProof(signatureFile));
      }

      await loan.update(updateData, { transaction: t });
      // Aprobado sin entregar: sin cuotas hasta que se marque pagado (ver markAsPaid).
      if (isPaidNow) await generateAndSaveSchedule(loan, { ...freq, transaction: t });

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'update',
        fieldChanged: 'status',
        previousValue: 'pending',
        newValue: loan.status,
        amount: loan.amount,
        context: { employee_id: loan.employee_id, paid: isPaidNow, currency: currencyFields.currency, exchange_rate_at_origin: currencyFields.exchange_rate_at_origin, num_installments: numInstallments, monthly_interest_percent: monthlyInterestPercent, installment_frequency: freq.frequency },
        userId: req.user?.id,
      }, t);

      await t.commit();
      res.status(200).json(loan);
    } catch (error) {
      await t.rollback();
      console.error('Error approving loan:', error);
      sendServerError(res, error);
    }
  },

  // PUT /api/loans/:id/mark-paid
  // En cuota fija, el plan de cuotas se arma (o se rearma) ACÁ, con la fecha real de entrega
  // como `start_date`: un préstamo aprobado sin entregar no descuenta nada. Un `discretionary`
  // viejo se marca pagado exactamente como siempre (sin cuotas, sin tocar start_date).
  markAsPaid: async (req, res) => {
    const t = await sequelize.transaction();
    try {
      const { id } = req.params;
      const { payment_method } = req.body;
      const proofFile = req.files?.file?.[0];
      const signatureFile = req.files?.signature?.[0];

      if (!payment_method) {
        await t.rollback();
        return res.status(400).json({ message: 'El método de pago es obligatorio' });
      }

      const loan = await Loan.findByPk(id, { transaction: t });
      if (!loan) {
        await t.rollback();
        return res.status(404).json({ message: 'Loan not found' });
      }
      if (loan.status !== 'approved') {
        await t.rollback();
        return res.status(400).json({ message: `No se puede marcar como pagado un préstamo en estado: ${loan.status}` });
      }

      const updateData = {
        status: 'active',
        payment_method,
        paid_at: new Date(),
        paid_by: req.user?.id,
        updated_by: req.user?.id,
      };

      if (proofFile) {
        Object.assign(updateData, await buildPaymentProof(proofFile));
      }
      if (signatureFile) {
        Object.assign(updateData, await buildSignatureProof(signatureFile));
      }

      // 'built' | 'rebuilt' | 'untouched' | null (discretionary)
      let scheduleAction = null;
      let existing = [];
      if (loan.plan_type === 'fixed_installments') {
        existing = await LoanInstallment.findAll({ where: { loan_id: loan.id }, transaction: t });
        // Caso legacy: si ya se descontó alguna cuota de un préstamo sin entregar, no se toca.
        if (existing.some((i) => i.status !== 'scheduled')) scheduleAction = 'untouched';
        else scheduleAction = existing.length > 0 ? 'rebuilt' : 'built';
      }
      const buildSchedule = scheduleAction === 'built' || scheduleAction === 'rebuilt';

      await loan.update(
        buildSchedule ? { ...updateData, start_date: todayLocalStr() } : updateData,
        { transaction: t }
      );

      if (buildSchedule) {
        if (existing.length > 0) {
          await LoanInstallment.destroy({ where: { loan_id: loan.id }, transaction: t });
        }
        const employee = await Employee.findByPk(loan.employee_id, { attributes: ['id', 'pay_type'], transaction: t });
        const freq = resolveFrequency(employee, loan.installment_frequency) || resolveFrequency(employee, undefined);
        await generateAndSaveSchedule(loan, { ...freq, transaction: t });
      }

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'update',
        fieldChanged: 'status',
        previousValue: 'approved',
        newValue: 'active',
        amount: loan.amount,
        context: {
          employee_id: loan.employee_id,
          paid: true,
          ...(scheduleAction ? { schedule: scheduleAction, installment_frequency: loan.installment_frequency } : {}),
        },
        userId: req.user?.id,
      }, t);

      await t.commit();
      res.status(200).json(loan);
    } catch (error) {
      await t.rollback();
      console.error('Error marking loan as paid:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // PUT /api/loans/:id/reject
  reject: async (req, res) => {
    try {
      const { id } = req.params;
      const loan = await Loan.findByPk(id);
      if (!loan) return res.status(404).json({ message: 'Loan not found' });
      if (loan.status !== 'pending') {
        return res.status(400).json({ message: `No se puede rechazar un préstamo en estado: ${loan.status}` });
      }

      await loan.update({
        status: 'rejected',
        rejection_reason: req.body.notes || null,
        updated_by: req.user?.id,
      });

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'update',
        fieldChanged: 'status',
        previousValue: 'pending',
        newValue: 'rejected',
        context: { employee_id: loan.employee_id },
        userId: req.user?.id,
      });

      res.status(200).json(loan);
    } catch (error) {
      console.error('Error rejecting loan:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // POST /api/loans/:id/apply-interest
  applyInterest: async (req, res) => {
    const t = await Loan.sequelize.transaction();
    try {
      const { id } = req.params;
      const loan = await Loan.findByPk(id, { transaction: t });
      if (!loan) {
        await t.rollback();
        return res.status(404).json({ message: 'Loan not found' });
      }
      if (loan.status !== 'active') {
        await t.rollback();
        return res.status(400).json({ message: 'Sólo se puede aplicar interés a préstamos activos' });
      }

      // Cuota fija (FLOWS.md §92): el interés va a la cola de saldos postergados. Con `preview`
      // se calcula igual y se deshace.
      if (loan.plan_type === 'fixed_installments') {
        const preview = req.body.preview === true;
        const notes = typeof req.body.notes === 'string' ? req.body.notes.trim() : '';
        if (!preview && !notes) {
          await t.rollback();
          return res.status(400).json({ message: 'Indicá el motivo del interés.' });
        }
        const result = await applyCarryoverInterest({
          loan,
          baseType: req.body.base_type,
          ratePercent: req.body.rate_percent,
          amount: req.body.amount,
          notes,
          userId: req.user?.id,
          transaction: t,
        });
        if (preview) await t.rollback();
        else await t.commit();
        return res.status(200).json({ ...result, preview, application: preview ? null : result.application, loan });
      }

      const rate = req.body.rate_percent !== undefined && req.body.rate_percent !== null && req.body.rate_percent !== ''
        ? Number(req.body.rate_percent)
        : Number(loan.interest_rate_percent);

      if (!rate || rate <= 0) {
        await t.rollback();
        return res.status(400).json({ message: 'Debe indicarse una tasa de interés mayor a cero' });
      }

      const capitalBefore = Number(loan.remaining_balance);
      const interestAmount = Math.round((capitalBefore * (rate / 100)) * 100) / 100;
      const capitalAfter = Math.round((capitalBefore + interestAmount) * 100) / 100;

      await loan.update({
        remaining_balance: capitalAfter,
        updated_by: req.user?.id,
      }, { transaction: t });

      const application = await LoanInterestApplication.create({
        loan_id: loan.id,
        applied_by: req.user?.id,
        applied_at: new Date().toISOString().split('T')[0],
        rate_percent_used: rate,
        capital_before: capitalBefore,
        interest_amount: interestAmount,
        capital_after: capitalAfter,
        notes: req.body.notes,
      }, { transaction: t });

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'update',
        fieldChanged: 'remaining_balance',
        previousValue: capitalBefore,
        newValue: capitalAfter,
        amount: interestAmount,
        context: { employee_id: loan.employee_id, rate_percent: rate },
        userId: req.user?.id,
      }, t);

      await t.commit();
      res.status(200).json({ loan, application });
    } catch (error) {
      await t.rollback();
      if (error instanceof LoanCarryoverError) return res.status(error.status).json({ message: error.message });
      console.error('Error applying interest to loan:', error);
      res.status(500).json({ message: 'Internal server error' });
    }
  },

  // PUT /api/loans/:id/interest-applications/:appId/cancel
  // Solo cuota fija: en un préstamo a discreción el interés ya está sumado al saldo.
  cancelInterest: async (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) return res.status(400).json({ message: 'Indicá el motivo de la anulación.' });

    const t = await Loan.sequelize.transaction();
    try {
      const loan = await Loan.findByPk(req.params.id, { transaction: t, lock: t.LOCK.UPDATE });
      const application = loan && await LoanInterestApplication.findOne({
        where: { id: req.params.appId, loan_id: loan.id }, transaction: t,
      });
      if (!application) {
        await t.rollback();
        return res.status(404).json({ message: 'Interés no encontrado.' });
      }
      if (loan.plan_type !== 'fixed_installments' || application.status !== 'active' || loan.status !== 'active') {
        await t.rollback();
        return res.status(400).json({ message: 'Solo se puede anular un interés vigente de un préstamo de cuota fija activo.' });
      }

      await cancelCarryoverInterest({ loan, application, reason, userId: req.user?.id, transaction: t });
      await t.commit();
      return res.status(200).json({ loan, application });
    } catch (error) {
      await t.rollback();
      if (error instanceof LoanCarryoverError) return res.status(error.status).json({ message: error.message });
      console.error('Error cancelling loan interest:', error);
      return res.status(500).json({ message: 'Internal server error' });
    }
  },

  // POST /api/loans/:id/settle
  // Liquidación del préstamo por baja del empleado (renuncia o despido) — NO es cancelación
  // anticipada por elección del empleado, esa no existe. La regla (cuota corriente completa, el
  // resto solo capital) vive en services/loanSettlement.js, que también usa el egreso de
  // empleados (PLAN_EGRESOS.md §6.2): este endpoint y el flujo de bajas comparten una sola
  // implementación.
  settle: async (req, res) => {
    const t = await sequelize.transaction();
    try {
      const { id } = req.params;
      const { reason, notes } = req.body;

      const loan = await Loan.findByPk(id, { transaction: t });
      if (!loan) {
        await t.rollback();
        return res.status(404).json({ message: 'Loan not found' });
      }

      const { total_charged } = await executeLoanSettlement({
        loan, transaction: t, userId: req.user?.id, reason, notes, trigger: 'settle',
      });

      await t.commit();
      res.status(200).json({ loan, total_charged });
    } catch (error) {
      await t.rollback();
      if (error instanceof LoanSettlementError) {
        return res.status(error.status).json({ message: error.message });
      }
      console.error('Error settling loan:', error);
      sendServerError(res, error);
    }
  },

  // PUT /api/loans/:id/reschedule
  // Editar los términos y rearmar el plan de un `active`/`approved` que todavía no descontó
  // ninguna cuota (ver findLoanChangeBlocker) — a diferencia de approve/markAsPaid, conserva
  // comprobante, firma y paid_at: es el mismo préstamo entregado, solo cambian sus términos.
  reschedule: async (req, res) => {
    const t = await sequelize.transaction();
    try {
      const { id } = req.params;
      const { amount, currency, num_installments, monthly_interest_percent, installment_frequency, start_date, notes, justification } = req.body;

      const trimmedJustification = (justification || '').trim();
      if (!trimmedJustification) {
        await t.rollback();
        return res.status(400).json({ message: 'La justificación es obligatoria.' });
      }

      const loan = await Loan.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!loan) {
        await t.rollback();
        return res.status(404).json({ message: 'Loan not found' });
      }

      const blocker = await findLoanChangeBlocker(loan, { transaction: t });
      if (blocker) {
        await t.rollback();
        return res.status(400).json({ message: blocker });
      }

      // La moneda no se puede cambiar en una reprogramación: es el mismo préstamo ya entregado.
      if (currency !== undefined && currency !== null && currency !== '' && currency !== loan.currency) {
        await t.rollback();
        return res.status(400).json({ message: 'No se puede cambiar la moneda de un préstamo ya entregado.' });
      }

      const numInstallments = Number(num_installments);
      if (!Number.isInteger(numInstallments) || numInstallments <= 0) {
        await t.rollback();
        return res.status(400).json({ message: 'La cantidad de cuotas es obligatoria y debe ser un entero mayor a cero.' });
      }
      const monthlyInterestPercent = monthly_interest_percent !== undefined && monthly_interest_percent !== null && monthly_interest_percent !== ''
        ? Number(monthly_interest_percent)
        : 0;
      const finalAmount = amount !== undefined && amount !== null && amount !== '' ? amount : loan.amount;
      const finalStartDate = start_date || loan.start_date;

      const employee = await Employee.findByPk(loan.employee_id, { attributes: ['id', 'pay_type'], transaction: t });
      const freq = resolveFrequency(employee, installment_frequency);
      if (!freq) {
        await t.rollback();
        return res.status(400).json({ message: "La frecuencia de cuotas debe ser 'monthly' o 'biweekly'." });
      }

      // La moneda no cambia en una reprogramación (ver validación arriba): se compara contra el
      // tope con la cotización de origen que el préstamo ya tenía.
      const maxLoanAmount = await getMaxLoanAmount();
      const maxAmountError = checkMaxLoanAmount(
        finalAmount,
        { currency: loan.currency, exchange_rate_at_origin: loan.exchange_rate_at_origin },
        maxLoanAmount
      );
      if (maxAmountError) {
        await t.rollback();
        return res.status(400).json({ message: maxAmountError });
      }

      const previousTerms = loanTermsSnapshot(loan);

      // La moneda no cambia, pero si el monto cambió en un préstamo USD, el equivalente en pesos
      // de origen (dato informativo) se recalcula con la misma cotización de entrega.
      const amountArsAtOrigin = loan.currency === 'USD'
        ? round2(Number(finalAmount) * Number(loan.exchange_rate_at_origin))
        : null;

      if (loan.status === 'active') {
        await LoanInstallment.destroy({ where: { loan_id: loan.id }, transaction: t });
        await loan.update({
          amount: finalAmount,
          amount_ars_at_origin: amountArsAtOrigin,
          remaining_balance: finalAmount,
          num_installments: numInstallments,
          monthly_interest_percent: monthlyInterestPercent,
          start_date: finalStartDate,
          notes: notes !== undefined ? notes : loan.notes,
          updated_by: req.user?.id,
        }, { transaction: t });
        // Rearma el plan entero; generateAndSaveSchedule ya deja installment_frequency,
        // installment_amount y due_period_type consistentes con la frecuencia nueva.
        await generateAndSaveSchedule(loan, { ...freq, transaction: t });
      } else {
        // approved: el plan se arma recién en markAsPaid, acá solo se cierran los términos.
        await loan.update({
          amount: finalAmount,
          amount_ars_at_origin: amountArsAtOrigin,
          remaining_balance: finalAmount,
          num_installments: numInstallments,
          monthly_interest_percent: monthlyInterestPercent,
          installment_frequency: freq.frequency,
          start_date: finalStartDate,
          notes: notes !== undefined ? notes : loan.notes,
          updated_by: req.user?.id,
        }, { transaction: t });
      }

      const newTerms = loanTermsSnapshot(loan);

      await LoanChangeAlert.create({
        loan_id: loan.id,
        employee_id: loan.employee_id,
        action: 'rescheduled',
        justification: trimmedJustification,
        previous_terms: previousTerms,
        new_terms: newTerms,
        created_by: req.user?.id,
      }, { transaction: t });

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'update',
        fieldChanged: 'schedule',
        previousValue: JSON.stringify(previousTerms),
        newValue: JSON.stringify(newTerms),
        amount: loan.amount,
        context: { employee_id: loan.employee_id, justification: trimmedJustification },
        userId: req.user?.id,
      }, t);

      await t.commit();
      res.status(200).json(loan);
    } catch (error) {
      await t.rollback();
      console.error('Error rescheduling loan:', error);
      sendServerError(res, error);
    }
  },

  // PUT /api/loans/:id/cancel
  // Préstamo cargado por error, sin descontar ninguna cuota. No se destruye (igual que la
  // anulación de adelantos pagados): queda `cancelled`, auditado, y las cuotas pasan a
  // `cancelled` para que findDueLoanInstallments/findActiveLoan las ignoren.
  cancel: async (req, res) => {
    const t = await sequelize.transaction();
    try {
      const { id } = req.params;
      const justification = (req.body?.justification || '').trim();
      if (!justification) {
        await t.rollback();
        return res.status(400).json({ message: 'La justificación es obligatoria.' });
      }

      const loan = await Loan.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!loan) {
        await t.rollback();
        return res.status(404).json({ message: 'Loan not found' });
      }

      const blocker = await findLoanChangeBlocker(loan, { transaction: t });
      if (blocker) {
        await t.rollback();
        return res.status(400).json({ message: blocker });
      }

      const previousStatus = loan.status;
      const previousTerms = loanTermsSnapshot(loan);

      await LoanInstallment.update(
        { status: 'cancelled' },
        { where: { loan_id: loan.id }, transaction: t }
      );

      await loan.update({
        status: 'cancelled',
        remaining_balance: 0,
        cancelled_at: new Date(),
        cancelled_by: req.user?.id,
        cancellation_reason: justification,
        updated_by: req.user?.id,
      }, { transaction: t });

      await LoanChangeAlert.create({
        loan_id: loan.id,
        employee_id: loan.employee_id,
        action: 'cancelled',
        justification,
        previous_terms: previousTerms,
        new_terms: null,
        created_by: req.user?.id,
      }, { transaction: t });

      await recordAudit({
        entityType: 'Loan',
        entityId: loan.id,
        action: 'update',
        fieldChanged: 'status',
        previousValue: previousStatus,
        newValue: 'cancelled',
        amount: loan.amount,
        context: { employee_id: loan.employee_id, justification },
        userId: req.user?.id,
      }, t);

      await t.commit();
      res.status(200).json(loan);
    } catch (error) {
      await t.rollback();
      console.error('Error cancelling loan:', error);
      sendServerError(res, error);
    }
  },
};

module.exports = loanController;
