const { sendServerError } = require("../helpers/httpErrors");
const { Op } = require("sequelize");
const db = require("../models");
const { uploadToR2, deleteFromR2, userHasPermission } = require("../helpers");
const { recordAudit } = require("../services/auditLogService");
const { findCurrentTermination } = require("../services/terminationGuards");
const { calculateTermination } = require("../services/terminationCalculationService");
const { discardDraftEntry, formatPeriodLabel, PayrollEntryDiscardError } = require("../services/payrollEntryDiscard");
const { NON_QUINCENA_TYPES } = require("../helpers/payPeriodTypes");
const {
  findActiveAgreement, createAgreement, updateAgreement, cancelAgreement, payInstallment, findOverdueInstallments,
} = require("../services/terminationAgreementService");
const {
  FinalPayrollError, INDEMNITY_LINE_TYPES, ensureFinalPeriod, loadFinalEntry, generateFinalPayroll, editFinalLine,
  discardDraftFinalPayroll, computePendingDebt, resolveDebt,
} = require("../services/finalPayrollService");
const {
  normalizeTerminationFields,
  buildWarnings,
  paymentDeadline,
  art80Deadline,
} = require("../helpers/terminationRules");

// Fecha local (no UTC): de noche en Argentina toISOString() ya devuelve el día siguiente.
const todayIso = () => new Date().toLocaleDateString("en-CA");

// cct_cap_amount es un monto: se oculta sin employee_salaries_read, mismo criterio que
// employeeController#stripSalaryFields (ver FLOWS.md §34).
const stripAmounts = (json) => {
  const { cct_cap_amount, ...rest } = json;
  return rest;
};

const serialize = (termination, req) => {
  const json = termination.toJSON ? termination.toJSON() : termination;
  return userHasPermission(req.user, "employee_salaries_read") ? json : stripAmounts(json);
};

const employeeAttributes = ["id", "name", "lastname", "dni", "hire_date", "status", "termination_date", "pay_type"];

const loadTermination = (id) =>
  db.EmployeeTermination.findByPk(id, {
    include: [
      { model: db.Employee, as: "employee", attributes: employeeAttributes },
      { model: db.User, as: "createdBy", attributes: ["id", "name", "lastname"] },
      { model: db.User, as: "confirmedBy", attributes: ["id", "name", "lastname"] },
      { model: db.User, as: "cancelledBy", attributes: ["id", "name", "lastname"] },
    ],
  });

const loadDocuments = (terminationId) =>
  db.EntityDocument.findAll({
    where: { employee_termination_id: terminationId },
    include: [
      { model: db.User, as: "uploader", attributes: ["id", "name", "lastname"] },
      { model: db.DocumentCategory, as: "documentCategory", attributes: ["id", "name"] },
    ],
    order: [["created_at", "DESC"]],
  });

const holidayDates = async () => {
  const holidays = await db.Holiday.findAll({ attributes: ["date"] });
  return new Set(holidays.map((h) => h.date));
};

/**
 * Liquidaciones en borrador que `confirm` absorbe (ver PLAN_BAJA_QUINCENA_V2.md §1.5): una
 * quincena que alcanza o supera la fecha de egreso se liquidaría dos veces con la final y
 * pagaría días posteriores al egreso, así que confirmar las elimina revirtiendo lo que ya
 * imputaban (`discardDraftEntry`) y sus haberes hasta la fecha de egreso van a la final.
 *
 * Lo mismo con el aguinaldo en borrador de un semestre que la final ya paga (PLAN_APERTURA_SAC.md):
 * el del egreso y, si egresa en enero o julio, el anterior, que la final liquida como "sin
 * liquidar". El de un semestre anterior que la final no toca se sigue debiendo y no se elimina.
 */
const absorbedPeriodsWhere = (terminationDate) => {
  const [year, month] = terminationDate.split("-").map(Number);
  const where = [
    { type: { [Op.notIn]: NON_QUINCENA_TYPES }, end_date: { [Op.gte]: terminationDate } },
    { type: "sac", end_date: { [Op.gte]: terminationDate } },
  ];
  if (month === 1) where.push({ type: "sac", year: year - 1, month: 12 });
  if (month === 7) where.push({ type: "sac", year, month: 6 });
  return { [Op.or]: where };
};

const findBlockingDraftEntries = (termination, transaction) =>
  db.PayrollEntry.findAll({
    where: { employee_id: termination.employee_id, status: "draft" },
    include: [
      {
        model: db.PayPeriod,
        as: "payPeriod",
        required: true,
        attributes: ["id", "type", "year", "month", "start_date", "end_date", "status"],
        where: absorbedPeriodsWhere(termination.termination_date),
      },
    ],
    // De la más nueva a la más vieja: así se descartan sin que una quede cobrando saldos
    // postergados de un préstamo que generó otra anterior (FLOWS.md §92).
    order: [[{ model: db.PayPeriod, as: "payPeriod" }, "start_date", "DESC"]],
    transaction,
  });

/**
 * Motivo por el que un borrador todavía no se puede confirmar: la fecha de egreso es futura.
 * Confirmar deja al empleado inactivo y lo saca de las quincenas, así que con una fecha futura
 * (ej: un preaviso que se trabaja) dejaría de liquidarse hoy — el borrador sirve justamente para
 * eso. Los borradores de la quincena en curso ya NO bloquean: se absorben al confirmar
 * (`draft_entries_to_discard` en `buildDetail`).
 */
const getConfirmBlockers = (termination) => {
  const blockers = [];
  if (termination.termination_date > todayIso()) {
    blockers.push(
      `La fecha de egreso (${termination.termination_date}) todavía no llegó. Confirmá el egreso a partir de esa fecha: hasta entonces el empleado sigue activo y se liquida con normalidad.`
    );
  }
  return blockers;
};

const buildDetail = async (termination, req) => {
  const [documents, holidays] = await Promise.all([loadDocuments(termination.id), holidayDates()]);
  const plainDocs = documents.map((d) => {
    const json = d.toJSON();
    json.created_at = json.created_at || json.createdAt;
    json.category_name = json.documentCategory?.name || null;
    return json;
  });

  const detail = serialize(termination, req);
  detail.documents = plainDocs;
  detail.payment_deadline = paymentDeadline(termination.termination_date, holidays);
  detail.art80_deadline = art80Deadline(termination.termination_date);
  detail.warnings = buildWarnings({
    termination: termination.toJSON(),
    documents: plainDocs,
    today: todayIso(),
  });
  detail.confirm_blockers = termination.status === "draft" ? getConfirmBlockers(termination) : [];

  // Liquidación final y deuda pendiente: son montos, así que sin employee_salaries_read solo viaja
  // el estado de la liquidación.
  const canSeeAmounts = userHasPermission(req.user, "employee_salaries_read");

  // Nombre a propósito distinto de `confirm_blockers` y del flag del request: no son la misma
  // cosa, así que no pueden compartir vocabulario (ver PLAN_BAJA_QUINCENA_V2.md §1.5).
  detail.draft_entries_to_discard = [];
  if (termination.status === "draft") {
    const draftEntries = await findBlockingDraftEntries(termination);
    if (draftEntries.length > 0) {
      const entryIds = draftEntries.map((e) => e.id);
      const [loanInstallmentCounts, advanceCounts, adjustmentCounts] = await Promise.all([
        db.LoanInstallment.findAll({
          where: { payroll_entry_id: { [Op.in]: entryIds } },
          attributes: ["payroll_entry_id", [db.sequelize.fn("COUNT", db.sequelize.col("id")), "count"]],
          group: ["payroll_entry_id"],
          raw: true,
        }),
        db.SalaryAdvance.findAll({
          where: { employee_id: termination.employee_id, pay_period_id: { [Op.in]: draftEntries.map((e) => e.pay_period_id) } },
          attributes: ["pay_period_id", [db.sequelize.fn("COUNT", db.sequelize.col("id")), "count"]],
          group: ["pay_period_id"],
          raw: true,
        }),
        db.PayrollAdjustment.findAll({
          where: { payroll_entry_id: { [Op.in]: entryIds } },
          attributes: ["payroll_entry_id", [db.sequelize.fn("COUNT", db.sequelize.col("id")), "count"]],
          group: ["payroll_entry_id"],
          raw: true,
        }),
      ]);
      const loanCountByEntry = new Map(loanInstallmentCounts.map((r) => [r.payroll_entry_id, Number(r.count)]));
      const advanceCountByPeriod = new Map(advanceCounts.map((r) => [r.pay_period_id, Number(r.count)]));
      const adjustmentCountByEntry = new Map(adjustmentCounts.map((r) => [r.payroll_entry_id, Number(r.count)]));

      detail.draft_entries_to_discard = draftEntries.map((entry) => ({
        entry_id: entry.id,
        pay_period_id: entry.pay_period_id,
        period_type: entry.payPeriod.type,
        period_label: formatPeriodLabel(entry.payPeriod),
        start_date: entry.payPeriod.start_date,
        end_date: entry.payPeriod.end_date,
        period_status: entry.payPeriod.status,
        gross_amount: canSeeAmounts ? entry.gross_amount : null,
        net_amount: canSeeAmounts ? entry.net_amount : null,
        has_adjustments: (adjustmentCountByEntry.get(entry.id) || 0) > 0,
        loan_installments: loanCountByEntry.get(entry.id) || 0,
        advances_linked: advanceCountByPeriod.get(entry.pay_period_id) || 0,
      }));
    }
  }

  const entry = await loadFinalEntry(termination);
  detail.final_payroll = entry ? serializeFinalEntry(entry, canSeeAmounts) : null;
  detail.pending_debt = canSeeAmounts && (termination.status === "confirmed" || termination.status === "settled")
    ? await computePendingDebt(termination)
    : null;
  const agreement = await findActiveAgreement(termination.id);
  detail.agreement = agreement ? serializeAgreement(agreement, canSeeAmounts) : null;
  detail.debt_resolution = termination.debt_resolution
    ? {
      resolution: termination.debt_resolution,
      amount: canSeeAmounts ? termination.debt_resolved_amount : null,
      resolved_at: termination.debt_resolved_at,
      payment_method: termination.debt_payment_method,
      notes: termination.debt_resolution_notes,
    }
    : null;
  return detail;
};

const serializeAgreement = (agreement, canSeeAmounts) => {
  const base = { id: agreement.id, status: agreement.status, agreement_date: agreement.agreement_date, homologated: agreement.homologated };
  if (!canSeeAmounts) return base;
  const today = todayIso();
  const installments = agreement.installments.map((i) => ({
    id: i.id,
    installment_number: i.installment_number,
    due_date: i.due_date,
    amount: Number(i.amount),
    paid_at: i.paid_at,
    payment_method: i.payment_method,
    payment_proof_url: i.payment_proof_url,
    payment_proof_name: i.payment_proof_name,
    signature_url: i.signature_url,
    overdue: !i.paid_at && i.due_date < today,
  }));
  const round = (n) => Math.round(n * 100) / 100;
  return {
    ...base,
    total_amount: Number(agreement.total_amount),
    notes: agreement.notes,
    paid_total: round(installments.filter((i) => i.paid_at).reduce((s, i) => s + i.amount, 0)),
    pending_total: round(installments.filter((i) => !i.paid_at).reduce((s, i) => s + i.amount, 0)),
    overdue_count: installments.filter((i) => i.overdue).length,
    installments,
  };
};

const serializeFinalEntry = (entry, canSeeAmounts) => {
  const base = { id: entry.id, status: entry.status, pay_period_id: entry.pay_period_id, paid_at: entry.paid_at, signed_at: entry.signed_at };
  if (!canSeeAmounts) return base;
  const lines = entry.lines.map((l) => ({
    id: l.id,
    item_key: l.item_key,
    label: l.label,
    line_type: l.line_type,
    group: INDEMNITY_LINE_TYPES.includes(l.line_type) ? "indemnity" : "remunerative",
    amount: Number(l.subtotal),
    suggested_amount: l.suggested_amount != null ? Number(l.suggested_amount) : null,
    edit_reason: l.edit_reason,
  }));
  const sum = (group) => Math.round(lines.filter((l) => l.group === group).reduce((s, l) => s + l.amount, 0) * 100) / 100;
  return {
    ...base,
    gross_amount: Number(entry.gross_amount),
    advances_deducted: Number(entry.advances_deducted),
    loan_installments_deducted: Number(entry.loan_installments_deducted),
    net_amount: Number(entry.net_amount),
    remunerative_total: sum("remunerative"),
    indemnity_total: sum("indemnity"),
    lines,
  };
};

const sendError = (res, error) => {
  if (error instanceof FinalPayrollError) return res.status(error.status).json({ error: error.message });
  return sendServerError(res, error);
};

module.exports = {
  getAll: async (req, res) => {
    try {
      const { employee_id, status } = req.query;
      const where = {};
      if (employee_id) where.employee_id = employee_id;
      if (status) where.status = status;

      const rows = await db.EmployeeTermination.findAll({
        where,
        include: [{ model: db.Employee, as: "employee", attributes: employeeAttributes }],
        order: [["created_at", "DESC"]],
      });
      return res.status(200).json({ count: rows.length, data: rows.map((r) => serialize(r, req)) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  get: async (req, res) => {
    try {
      const termination = await loadTermination(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      return res.status(200).json({ data: await buildDetail(termination, req) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // GET /employee-terminations/:id/calculation — desglose completo de la liquidación del egreso
  // (solo lectura, no genera nada). Es una propuesta: ver helpers/terminationCalculations.js.
  calculation: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      return res.status(200).json({ data: await calculateTermination(termination) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  create: async (req, res) => {
    try {
      const { employee_id } = req.body;
      if (!employee_id) return res.status(400).json({ error: "El empleado es obligatorio." });

      const employee = await db.Employee.findByPk(employee_id);
      if (!employee) return res.status(404).json({ error: "Empleado no encontrado." });

      const current = await findCurrentTermination(employee.id);
      if (current) {
        return res.status(400).json({ error: "El empleado ya tiene un egreso en curso. Anulalo antes de cargar uno nuevo." });
      }
      if (employee.status === "inactive") {
        return res.status(400).json({ error: "El empleado ya está dado de baja." });
      }

      const { errors, values } = normalizeTerminationFields(req.body, { hireDate: employee.hire_date });
      if (errors.length > 0) return res.status(400).json({ error: errors[0], errors });

      const termination = await db.EmployeeTermination.create({
        ...values,
        employee_id: employee.id,
        status: "draft",
        created_by: req.user.id,
      });

      await recordAudit({
        entityType: "EmployeeTermination",
        entityId: termination.id,
        action: "create",
        fieldChanged: "status",
        newValue: "draft",
        context: { employee_id: employee.id, type: termination.type, termination_date: termination.termination_date },
        userId: req.user.id,
      });

      return res.status(201).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // PUT /employee-terminations/:id — en borrador se edita todo; con el egreso ya vigente solo el
  // certificado del art. 80 y las notas (las fechas y el tipo ya movieron al empleado).
  update: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });

      if (termination.status === "cancelled") {
        return res.status(400).json({ error: "El egreso está anulado: no se puede editar." });
      }

      if (termination.status !== "draft") {
        const patch = {};
        if (req.body.art80_delivered_at !== undefined) {
          const { errors, values } = normalizeTerminationFields(
            { ...termination.toJSON(), art80_delivered_at: req.body.art80_delivered_at },
          );
          if (errors.length > 0) return res.status(400).json({ error: errors[0], errors });
          patch.art80_delivered_at = values.art80_delivered_at;
        }
        if (req.body.notes !== undefined) patch.notes = req.body.notes || null;
        await termination.update(patch);
        return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
      }

      const employee = await db.Employee.findByPk(termination.employee_id);
      const merged = { ...termination.toJSON(), ...req.body };
      // El tipo y el empleado no cambian: para eso se anula y se carga otro.
      merged.type = termination.type;
      const { errors, values } = normalizeTerminationFields(merged, { hireDate: employee.hire_date });
      if (errors.length > 0) return res.status(400).json({ error: errors[0], errors });

      await termination.update(values);
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // PUT /employee-terminations/:id/confirm — el empleado pasa a inactivo con su fecha de egreso.
  confirm: async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id, { transaction: t });
      if (!termination) {
        await t.rollback();
        return res.status(404).json({ error: "Egreso no encontrado." });
      }
      if (termination.status !== "draft") {
        await t.rollback();
        return res.status(400).json({ error: `No se puede confirmar un egreso en estado: ${termination.status}.` });
      }

      const blockers = getConfirmBlockers(termination);
      if (blockers.length > 0) {
        await t.rollback();
        return res.status(400).json({ error: blockers[0], errors: blockers });
      }

      const draftEntries = await findBlockingDraftEntries(termination, t);
      const discardDraftEntries = req.body.discard_draft_entries === true;
      if (draftEntries.length > 0 && !discardDraftEntries) {
        await t.rollback();
        const errors = draftEntries.map((entry) => {
          if (entry.payPeriod.type === "sac") {
            return (
              `Tiene una liquidación en borrador del aguinaldo (${formatPeriodLabel(entry.payPeriod)}). ` +
              `Confirmá la baja eligiendo liquidar todo en la liquidación final (se elimina ese borrador).`
            );
          }
          const canDeleteFromLiquidaciones = entry.payPeriod.status !== "paid";
          return (
            `Tiene una liquidación en borrador en la quincena ${formatPeriodLabel(entry.payPeriod)}. ` +
            `Confirmá la baja eligiendo liquidar todo en la liquidación final (se elimina ese borrador)` +
            (canDeleteFromLiquidaciones ? ", o eliminalo desde Liquidaciones." : ".")
          );
        });
        return res.status(400).json({ error: errors[0], errors });
      }
      if (draftEntries.length > 0 && discardDraftEntries && !userHasPermission(req.user, "payroll_write")) {
        await t.rollback();
        return res.status(400).json({
          error: "Para eliminar la liquidación en borrador necesitás permiso de liquidaciones; pedile a quien liquida que confirme la baja.",
        });
      }

      const discardedSummaries = [];
      for (const entry of draftEntries) {
        discardedSummaries.push(
          await discardDraftEntry(entry, { userId: req.user.id, trigger: "termination_confirm", transaction: t })
        );
      }

      const employee = await db.Employee.findByPk(termination.employee_id, { transaction: t });
      const previousStatus = employee.status;
      await employee.update({ status: "inactive", termination_date: termination.termination_date }, { transaction: t });

      // La liquidación final del mes del egreso vive en un período `final` (uno por mes, idempotente).
      const [ty, tm] = termination.termination_date.split("-").map(Number);
      await ensureFinalPeriod(ty, tm, t);
      await termination.update(
        { status: "confirmed", confirmed_at: new Date(), confirmed_by: req.user.id },
        { transaction: t }
      );

      await recordAudit(
        {
          entityType: "EmployeeTermination",
          entityId: termination.id,
          action: "update",
          fieldChanged: "status",
          previousValue: "draft",
          newValue: "confirmed",
          context: {
            employee_id: employee.id,
            previous_employee_status: previousStatus,
            termination_date: termination.termination_date,
            discarded_draft_entries: discardedSummaries,
          },
          userId: req.user.id,
        },
        t
      );

      await t.commit();
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      await t.rollback();
      if (error instanceof PayrollEntryDiscardError) return res.status(error.status).json({ error: error.message });
      return sendServerError(res, error);
    }
  },

  // PUT /employee-terminations/:id/cancel — solo mientras no haya liquidación final confirmada
  // ni pagada. Si ya regía, devuelve al empleado a activo.
  cancel: async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
      const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
      if (!reason) {
        await t.rollback();
        return res.status(400).json({ error: "El motivo de la anulación es obligatorio." });
      }

      const termination = await db.EmployeeTermination.findByPk(req.params.id, { transaction: t });
      if (!termination) {
        await t.rollback();
        return res.status(404).json({ error: "Egreso no encontrado." });
      }
      if (termination.status === "cancelled") {
        await t.rollback();
        return res.status(400).json({ error: "El egreso ya está anulado." });
      }
      if (termination.status === "settled") {
        await t.rollback();
        return res.status(400).json({ error: "No se puede anular un egreso ya liquidado y pagado." });
      }
      if (termination.final_payroll_entry_id) {
        const entry = await db.PayrollEntry.findByPk(termination.final_payroll_entry_id, { transaction: t });
        if (entry && entry.status !== "draft") {
          await t.rollback();
          return res.status(400).json({ error: "No se puede anular un egreso con la liquidación final confirmada o pagada." });
        }
      }

      const previousStatus = termination.status;
      await discardDraftFinalPayroll(termination, t);
      if (previousStatus === "confirmed") {
        const employee = await db.Employee.findByPk(termination.employee_id, { transaction: t });
        await employee.update({ status: "active", termination_date: null }, { transaction: t });
      }
      await termination.update(
        { status: "cancelled", cancelled_at: new Date(), cancelled_by: req.user.id, cancellation_reason: reason },
        { transaction: t }
      );

      await recordAudit(
        {
          entityType: "EmployeeTermination",
          entityId: termination.id,
          action: "update",
          fieldChanged: "status",
          previousValue: previousStatus,
          newValue: "cancelled",
          context: { employee_id: termination.employee_id },
          userId: req.user.id,
          notes: reason,
        },
        t
      );

      await t.commit();
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      await t.rollback();
      return sendServerError(res, error);
    }
  },

  // POST /employee-terminations/:id/final-payroll — genera o regenera (en borrador) la liquidación final.
  generateFinalPayroll: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      await generateFinalPayroll(termination, { userId: req.user.id });
      return res.status(201).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  // PUT /employee-terminations/:id/final-payroll/lines/:lineId — corrige un monto, con motivo.
  editFinalLine: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      await editFinalLine(termination, req.params.lineId, req.body, { userId: req.user.id });
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  // POST /employee-terminations/:id/debt — resuelve la deuda pendiente (devuelta o condonada).
  resolveDebt: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      await resolveDebt(
        termination,
        { resolution: req.body.resolution, paymentMethod: req.body.payment_method, notes: req.body.notes },
        { userId: req.user.id }
      );
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  // POST/PUT /employee-terminations/:id/agreement — acuerdo de pago de la indemnización en cuotas fijas.
  createAgreement: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      await createAgreement(termination, req.body, { userId: req.user.id });
      return res.status(201).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  updateAgreement: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      await updateAgreement(termination, req.body, { userId: req.user.id });
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  cancelAgreement: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      await cancelAgreement(termination, { reason: req.body.reason }, { userId: req.user.id });
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  // PUT /employee-terminations/:id/agreement/installments/:number/pay (multipart: file, signature)
  payInstallment: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });
      await payInstallment(
        termination,
        req.params.number,
        {
          payment_method: req.body.payment_method,
          paid_at: req.body.paid_at,
          proofFile: req.files?.file?.[0],
          signatureFile: req.files?.signature?.[0],
        },
        { userId: req.user.id }
      );
      return res.status(200).json({ data: await buildDetail(await loadTermination(termination.id), req) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  // GET /employee-terminations/agreement-alerts — cuotas vencidas sin pagar (aviso del tablero).
  agreementAlerts: async (req, res) => {
    try {
      return res.status(200).json({ data: await findOverdueInstallments() });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // GET /employee-terminations/pending-confirm-alerts — egresos en borrador cuya fecha ya pasó
  // (aviso del tablero, PLAN_BAJA_QUINCENA_V2.md §1.6). Sin montos: no lleva employee_salaries_read.
  pendingConfirmAlerts: async (req, res) => {
    try {
      const today = todayIso();
      const terminations = await db.EmployeeTermination.findAll({
        where: { status: "draft", termination_date: { [Op.lte]: today } },
        include: [{ model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] }],
      });
      const msPerDay = 24 * 60 * 60 * 1000;
      const data = terminations.map((termination) => ({
        id: termination.id,
        type: termination.type,
        termination_date: termination.termination_date,
        days_overdue: Math.floor((new Date(today) - new Date(termination.termination_date)) / msPerDay),
        employee: {
          id: termination.employee.id,
          name: termination.employee.name,
          lastname: termination.employee.lastname,
        },
      }));
      return res.status(200).json({ data });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Los papeles se pueden cargar en cualquier estado (incluso settled o cancelled): los de un
  // juicio llegan meses después.
  uploadDocument: async (req, res) => {
    try {
      const termination = await db.EmployeeTermination.findByPk(req.params.id);
      if (!termination) return res.status(404).json({ error: "Egreso no encontrado." });

      const { title, notes, document_category_id } = req.body;
      const file = req.file;
      if (!file) return res.status(400).json({ error: "No se adjuntó ningún archivo." });
      if (!title || !title.trim()) return res.status(400).json({ error: "El título es obligatorio." });

      let categoryId = null;
      if (document_category_id) {
        const category = await db.DocumentCategory.findByPk(document_category_id);
        if (!category || category.applies_to !== "employee") {
          return res.status(400).json({ error: "La categoría de documento no es válida para empleados." });
        }
        categoryId = category.id;
      }

      const folder = `documents/employee/${termination.employee_id}`;
      const file_url = await uploadToR2(file, folder);
      const file_key = file_url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, "");

      const document = await db.EntityDocument.create({
        title: title.trim(),
        notes: notes || null,
        entity_type: "employee",
        entity_id: termination.employee_id,
        employee_termination_id: termination.id,
        document_category_id: categoryId,
        file_url,
        file_key,
        file_name: file.originalname,
        expiration_date: null,
        alert_status: "pending",
        uploaded_by: req.user.id,
        is_renewable: false,
      });

      return res.status(201).json({ data: document });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  destroyDocument: async (req, res) => {
    try {
      const document = await db.EntityDocument.findOne({
        where: { id: req.params.docId, employee_termination_id: req.params.id },
      });
      if (!document) return res.status(404).json({ error: "Documento no encontrado." });

      if (document.file_url) await deleteFromR2(document.file_url);
      await document.destroy();
      return res.status(200).json({ message: "Documento eliminado correctamente." });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};
