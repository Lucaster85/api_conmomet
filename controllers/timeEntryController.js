const { sendServerError } = require("../helpers/httpErrors");
const { Op } = require("sequelize");
const db = require("../models");
const { recordAudit } = require("../services/auditLogService");
const { findTerminationInForce } = require("../services/terminationGuards");
const { NON_QUINCENA_TYPES } = require("../helpers/payPeriodTypes");
const { userHasPermission } = require("../helpers");
const { checkNewAbsence, hasHours } = require("../services/attendanceService");

/**
 * Calcula horas regulares a partir de check_in y check_out.
 * @param {string} checkIn - "HH:MM"
 * @param {string} checkOut - "HH:MM"
 * @returns {number}
 */
function calculateRegularHours(checkIn, checkOut) {
  const [inH, inM] = checkIn.split(":").map(Number);
  const [outH, outM] = checkOut.split(":").map(Number);
  const inMinutes = inH * 60 + inM;
  const outMinutes = outH * 60 + outM;
  return Math.round(((outMinutes - inMinutes) / 60) * 100) / 100;
}

/**
 * Verifica si dos rangos de tiempo se superponen.
 * Normaliza a HH:MM para evitar falsos positivos por formato HH:MM vs HH:MM:SS.
 */
function normalizeTime(t) {
  return t ? t.substring(0, 5) : t;
}

function timesOverlap(aIn, aOut, bIn, bOut) {
  const a1 = normalizeTime(aIn), a2 = normalizeTime(aOut);
  const b1 = normalizeTime(bIn), b2 = normalizeTime(bOut);
  return a1 < b2 && a2 > b1;
}

module.exports = {
  getAll: async (req, res) => {
    try {
      const { employee_id, project_id, plant_id, date_from, date_to, status, is_plant_hours, oca_id, vehicle_id, supervisor_id, include_voided } = req.query;
      const where = {};

      if (employee_id) where.employee_id = employee_id;
      if (project_id) where.project_id = project_id;
      if (plant_id) where.plant_id = plant_id;
      if (status) {
        where.status = status;
      } else if (include_voided !== "true") {
        where.status = { [Op.ne]: "voided" };
      }
      if (vehicle_id) where.vehicle_id = vehicle_id;
      if (supervisor_id) where.supervisor_id = supervisor_id;
      if (is_plant_hours !== undefined) {
        where.is_plant_hours = is_plant_hours === "true" || is_plant_hours === true;
      }
      if (oca_id) {
        where.oca_id = oca_id === "null" ? null : oca_id;
      }
      if (date_from || date_to) {
        where.date = {};
        if (date_from) where.date[Op.gte] = date_from;
        if (date_to) where.date[Op.lte] = date_to;
      }

      const { count, rows } = await db.TimeEntry.findAndCountAll({
        where,
        include: [
          { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname", "pay_type"] },
          { model: db.Plant, as: "plant", attributes: ["id", "name"] },
          { model: db.Project, as: "project", attributes: ["id", "name", "code"] },
          { model: db.PayrollConcept, as: "concept", attributes: ["id", "name", "code", "is_crane_hours"] },
          { model: db.BudgetItemType, as: "projectItemType", attributes: ["id", "name"] },
          { model: db.User, as: "registeredBy", attributes: ["id", "name", "lastname"] },
          { model: db.User, as: "approvedBy", attributes: ["id", "name", "lastname"] },
          { model: db.ClientSupervisor, as: "supervisor", attributes: ["id", "name", "lastname"] },
          { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate", "type"] },
          { model: db.Oca, as: "oca", attributes: ["id", "number", "type", "status"] },
        ],
        order: [["date", "DESC"], ["check_in", "ASC"]],
      });
      return res.status(200).json({ count, data: rows });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  /**
   * Carga batch: acepta employee_ids (array) y crea un registro por cada uno.
   */
  create: async (req, res) => {
    const { employee_ids, project_id, plant_id, date, check_in, check_out, concept_id, overtime_50_hours, overtime_100_hours, is_late, notes, is_plant_hours, supervisor_id, vehicle_id, generates_oca, budget_item_type_id, late_hours, late_justified } = req.body;

    if (!employee_ids || !Array.isArray(employee_ids) || employee_ids.length === 0) {
      return res.status(400).json({ error: "Debe seleccionar al menos un empleado." });
    }
    if (!date || !check_in || !check_out) {
      return res.status(400).json({ error: "Fecha, hora de ingreso y hora de egreso son obligatorios." });
    }

    // is_plant_hours ("PEP", cuenta como permanencia en planta) y generates_oca (queda
    // disponible para un remito) son independientes — "OCA sin PEP" es is_plant_hours=false +
    // generates_oca=true. Sin envío explícito, generates_oca default es false: una carga de
    // horas que no toca estos checkboxes no debe generar OCA por accidente.
    const finalIsPlantHours = is_plant_hours || false;
    const finalGeneratesOca = generates_oca !== undefined ? generates_oca : false;

    if ((finalIsPlantHours || finalGeneratesOca) && !supervisor_id) {
      return res.status(400).json({ error: "Las horas marcadas como 'Horas en Planta' u 'OCA sin PEP' requieren un supervisor asignado." });
    }

    if (concept_id) {
      const concept = await db.PayrollConcept.findByPk(concept_id);
      if (concept && concept.is_crane_hours && !vehicle_id) {
        return res.status(400).json({ error: "Este concepto requiere seleccionar un vehículo/grúa." });
      }
    }

    // Block if pay period is closed or paid
    const payPeriod = await db.PayPeriod.findOne({
      where: {
        start_date: { [Op.lte]: date },
        end_date: { [Op.gte]: date },
        type: { [Op.notIn]: NON_QUINCENA_TYPES }, // el aguinaldo y la liquidación final abarcan más que una quincena: no bloquean la carga de horas
      }
    });

    if (payPeriod && (payPeriod.status === "closed" || payPeriod.status === "paid")) {
      return res.status(400).json({ error: "No se pueden cargar horas en una quincena que ya está cerrada o pagada." });
    }

    if (project_id) {
      const project = await db.Project.findByPk(project_id);
      if (!project) {
        return res.status(400).json({ error: "Proyecto no encontrado." });
      }
      if (project.status === "completed" || project.status === "cancelled") {
        return res.status(400).json({
          error: `No se pueden registrar horas en un proyecto finalizado o cancelado (${project.status === 'completed' ? 'Completado' : 'Cancelado'}).`,
        });
      }
    }

    const regular_hours = calculateRegularHours(check_in, check_out);
    if (regular_hours <= 0) {
      return res.status(400).json({ error: "La hora de egreso debe ser mayor a la de ingreso." });
    }

    try {
      // Llegada tarde (FLOWS.md §106): además de las horas, carga la falta parcial en Presentismo.
      // Se valida antes de guardar nada, para que no quede la hora sin su falta.
      let absence = null;
      if (hasHours(late_hours)) {
        // Descuenta sueldo: pide el mismo permiso que cargar la falta desde Presentismo.
        if (!userHasPermission(req.user, "attendance_write")) {
          return res.status(401).json({ error: "No tenés permiso para registrar faltas en Presentismo.", code: "forbidden" });
        }
        if (employee_ids.length !== 1) {
          return res.status(400).json({ error: "La llegada tarde se carga de a un empleado." });
        }
        const employee = await db.Employee.findByPk(employee_ids[0]);
        if (!employee) return res.status(400).json({ error: "Empleado no encontrado." });

        // Desde acá no se suma a una falta ya cargada: evita descontar dos veces la misma llegada tarde.
        const checked = await checkNewAbsence(employee, date, late_hours, { allowPartials: false });
        if (checked.error) {
          const hint = checked.duplicate ? " Se corrige desde Presentismo." : "";
          return res.status(400).json({ error: `${checked.error}${hint}` });
        }

        absence = {
          employee_id: employee.id,
          date,
          status: late_justified ? "justified" : "absent",
          hours: checked.hours,
          notes: "Llegada tarde — cargada desde Carga de horas",
        };
      }

      const holiday = await db.Holiday.findOne({ where: { date } });
      const created = [];
      const errors = [];

      for (const empId of employee_ids) {
        // Validate employee exists
        const employee = await db.Employee.findByPk(empId);
        if (!employee) {
          errors.push({ employee_id: empId, error: "Empleado no encontrado." });
          continue;
        }

        // Egreso confirmado: no se cargan horas posteriores al último día de la relación laboral.
        const termination = await findTerminationInForce(empId);
        if (termination && date > termination.termination_date) {
          errors.push({
            employee_id: empId,
            employee_name: `${employee.name} ${employee.lastname}`,
            error: `El empleado egresó el ${termination.termination_date}: no se pueden cargar horas posteriores a esa fecha.`,
          });
          continue;
        }

        // Feriado + jornalizado: el feriado trabajado ya se liquida al doble en el motor de
        // liquidación (ver generateFlexibleLines), así que un recargo 50%/100% ese mismo día
        // triplicaría el pago. Se ignora lo que mande el cliente y se graba 0.
        const isHolidayForHourly = !!holiday && employee.pay_type === 'hourly';
        const finalOt50 = isHolidayForHourly ? 0 : (overtime_50_hours || 0);
        const finalOt100 = isHolidayForHourly ? 0 : (overtime_100_hours || 0);

        // Validar para jornalizados: las horas extras son un subconjunto de las horas trabajadas
        if (employee.pay_type === 'hourly') {
          const totalExtras = parseFloat(finalOt50 || 0) + parseFloat(finalOt100 || 0);
          if (totalExtras > regular_hours) {
            errors.push({
              employee_id: empId,
              employee_name: `${employee.name} ${employee.lastname}`,
              error: `Las horas con recargo (${totalExtras}) no pueden exceder las horas trabajadas (${regular_hours}).`
            });
            continue;
          }
        }

        // Check for overlapping blocks on the same day
        console.log(`[DEBUG OVERLAP] Checking overlap for empId: ${empId}, date: ${date}, check_in: ${check_in}, check_out: ${check_out}`);
        const existing = await db.TimeEntry.findAll({
          where: {
            employee_id: empId,
            date,
            status: { [Op.in]: ["pending", "approved"] },
          },
        });
        console.log(`[DEBUG OVERLAP] Found ${existing.length} existing non-voided entries for this day:`);
        existing.forEach(entry => {
          console.log(`  -> ID: ${entry.id}, status: ${entry.status}, check_in: ${entry.check_in}, check_out: ${entry.check_out}`);
        });

        const hasOverlap = existing.some(entry => {
          const overlap = timesOverlap(check_in, check_out, entry.check_in, entry.check_out);
          console.log(`  -> Comparing [${check_in} - ${check_out}] with entry ID ${entry.id} [${entry.check_in} - ${entry.check_out}]: overlap = ${overlap}`);
          return overlap;
        });

        if (hasOverlap) {
          console.log(`[DEBUG OVERLAP] Overlap detected for empId: ${empId}. Rejecting.`);
          errors.push({ employee_id: empId, employee_name: `${employee.name} ${employee.lastname}`, error: "Ya existe un bloque de horas que se superpone en esa fecha." });
          continue;
        }

        // Auto-approval: if registered_by (current user) is not the employee's own user
        const isSupervisor = req.user.id !== employee.user_id;
        const entryStatus = isSupervisor ? "approved" : "pending";

        const entry = await db.sequelize.transaction(async (transaction) => {
          if (absence) await db.Attendance.create(absence, { transaction });
          return db.TimeEntry.create({
            employee_id: empId,
            project_id: project_id || null,
            plant_id: plant_id || null,
            concept_id: concept_id || null,
            budget_item_type_id: budget_item_type_id || null,
            is_plant_hours: finalIsPlantHours,
            generates_oca: finalGeneratesOca,
            supervisor_id: supervisor_id || null,
            vehicle_id: vehicle_id || null,
            date,
            check_in,
            check_out,
            regular_hours,
            overtime_50_hours: finalOt50,
            overtime_100_hours: finalOt100,
            is_late: !!absence || is_late || false,
            notes,
            registered_by: req.user.id,
            approved_by: isSupervisor ? req.user.id : null,
            approved_at: isSupervisor ? new Date() : null,
            status: entryStatus,
          }, { transaction });
        });

        created.push(entry);
      }

      return res.status(201).json({ data: created, errors });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  update: async (req, res) => {
    try {
      const entry = await db.TimeEntry.findByPk(req.params.id);
      if (!entry) return res.status(404).json({ error: "Registro no encontrado." });
      if (entry.status === "voided") return res.status(400).json({ error: "No se puede editar un registro anulado." });

      if (entry.oca_id) {
        return res.status(400).json({ error: "No se puede modificar un registro de horas que ya ha sido asignado a un Remito / OCA." });
      }

      const { project_id, plant_id, date, check_in, check_out, overtime_50_hours, overtime_100_hours, is_late, notes, concept_id, is_plant_hours, supervisor_id, vehicle_id, generates_oca, budget_item_type_id } = req.body;

      const newDate = date || entry.date;
      const payPeriod = await db.PayPeriod.findOne({
        where: {
          start_date: { [Op.lte]: newDate },
          end_date: { [Op.gte]: newDate },
          type: { [Op.notIn]: NON_QUINCENA_TYPES },
        }
      });
      const holiday = await db.Holiday.findOne({ where: { date: newDate } });

      if (payPeriod && (payPeriod.status === "closed" || payPeriod.status === "paid")) {
        return res.status(400).json({ error: "No se pueden modificar horas en una quincena que ya está cerrada o pagada." });
      }

      const finalProjectId = project_id !== undefined ? project_id : entry.project_id;
      if (finalProjectId) {
        const project = await db.Project.findByPk(finalProjectId);
        if (!project) {
          return res.status(400).json({ error: "Proyecto no encontrado." });
        }
        if (project.status === "completed" || project.status === "cancelled") {
          const isChangingProject = project_id !== undefined && project_id !== entry.project_id;
          const isAlteringHoursOrDates = check_in !== undefined || check_out !== undefined || date !== undefined || overtime_50_hours !== undefined || overtime_100_hours !== undefined;
          
          if (isChangingProject || isAlteringHoursOrDates) {
            return res.status(400).json({
              error: `No se pueden registrar o modificar horas en un proyecto finalizado o cancelado (${project.status === 'completed' ? 'Completado' : 'Cancelado'}).`,
            });
          }
        }
      }

      const finalIsPlantHours = is_plant_hours !== undefined ? is_plant_hours : entry.is_plant_hours;
      const finalGeneratesOca = generates_oca !== undefined ? generates_oca : entry.generates_oca;
      const finalSupervisorId = supervisor_id !== undefined ? supervisor_id : entry.supervisor_id;
      if ((finalIsPlantHours || finalGeneratesOca) && !finalSupervisorId) {
        return res.status(400).json({ error: "Las horas marcadas como 'Horas en Planta' u 'OCA sin PEP' requieren un supervisor asignado." });
      }

      const finalConceptId = concept_id !== undefined ? concept_id : entry.concept_id;
      const finalVehicleId = vehicle_id !== undefined ? vehicle_id : entry.vehicle_id;
      if (finalConceptId) {
        const concept = await db.PayrollConcept.findByPk(finalConceptId);
        if (concept && concept.is_crane_hours && !finalVehicleId) {
          return res.status(400).json({ error: "Este concepto requiere seleccionar un vehículo/grúa." });
        }
      }

      let regular_hours = entry.regular_hours;
      const newCheckIn = check_in || entry.check_in;
      const newCheckOut = check_out || entry.check_out;

      if (check_in || check_out) {
        regular_hours = calculateRegularHours(newCheckIn, newCheckOut);
        if (regular_hours <= 0) {
          return res.status(400).json({ error: "La hora de egreso debe ser mayor a la de ingreso." });
        }
      }

      // Validar para jornalizados: las horas extras son un subconjunto de las horas trabajadas
      const employee = await db.Employee.findByPk(entry.employee_id);
      if (date) {
        const termination = await findTerminationInForce(entry.employee_id);
        if (termination && date > termination.termination_date) {
          return res.status(400).json({ error: `El empleado egresó el ${termination.termination_date}: no se pueden cargar horas posteriores a esa fecha.` });
        }
      }
      // Feriado + jornalizado: mismo criterio que en create — el feriado trabajado ya se
      // liquida al doble, así que se ignora cualquier recargo enviado y se graba 0.
      const isHolidayForHourly = !!holiday && employee && employee.pay_type === 'hourly';
      const finalOt50 = isHolidayForHourly ? 0 : (overtime_50_hours !== undefined ? overtime_50_hours : entry.overtime_50_hours);
      const finalOt100 = isHolidayForHourly ? 0 : (overtime_100_hours !== undefined ? overtime_100_hours : entry.overtime_100_hours);
      if (employee && employee.pay_type === 'hourly') {
        const totalExtras = parseFloat(finalOt50 || 0) + parseFloat(finalOt100 || 0);
        if (totalExtras > regular_hours) {
          return res.status(400).json({ error: `Las horas con recargo (${totalExtras}) no pueden exceder las horas trabajadas (${regular_hours}).` });
        }
      }

      // Check overlap if date or times changed
      if (date || check_in || check_out) {
        const existing = await db.TimeEntry.findAll({
          where: {
            employee_id: entry.employee_id,
            date: date || entry.date,
            status: { [Op.in]: ["pending", "approved"] },
            id: { [Op.ne]: entry.id },
          },
        });

        const hasOverlap = existing.some(e =>
          timesOverlap(newCheckIn, newCheckOut, e.check_in, e.check_out)
        );

        if (hasOverlap) {
          return res.status(400).json({ error: "El horario se superpone con otro bloque existente." });
        }
      }

      await entry.update({
        project_id: project_id !== undefined ? project_id : entry.project_id,
        plant_id: plant_id !== undefined ? plant_id : entry.plant_id,
        concept_id: concept_id !== undefined ? concept_id : entry.concept_id,
        budget_item_type_id: budget_item_type_id !== undefined ? budget_item_type_id : entry.budget_item_type_id,
        is_plant_hours: finalIsPlantHours,
        generates_oca: finalGeneratesOca,
        supervisor_id: supervisor_id !== undefined ? supervisor_id : entry.supervisor_id,
        vehicle_id: vehicle_id !== undefined ? vehicle_id : entry.vehicle_id,
        date: date || entry.date,
        check_in: newCheckIn,
        check_out: newCheckOut,
        regular_hours,
        overtime_50_hours: finalOt50,
        overtime_100_hours: finalOt100,
        is_late: is_late !== undefined ? is_late : entry.is_late,
        notes: notes !== undefined ? notes : entry.notes,
      });

      return res.status(200).json({ data: entry });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  /**
   * Anular un registro de horas (no se borran, solo se anulan).
   */
  void: async (req, res) => {
    const transaction = await db.sequelize.transaction();
    try {
      const entry = await db.TimeEntry.findByPk(req.params.id, { transaction });
      if (!entry) {
        await transaction.rollback();
        return res.status(404).json({ error: "Registro no encontrado." });
      }
      if (entry.status === "voided") {
        await transaction.rollback();
        return res.status(400).json({ error: "El registro ya está anulado." });
      }

      const payPeriod = await db.PayPeriod.findOne({
        where: {
          start_date: { [Op.lte]: entry.date },
          end_date: { [Op.gte]: entry.date },
          type: { [Op.notIn]: NON_QUINCENA_TYPES },
        },
        transaction,
      });

      if (payPeriod && (payPeriod.status === "closed" || payPeriod.status === "paid")) {
        await transaction.rollback();
        return res.status(400).json({ error: "No se pueden anular horas en una quincena que ya está cerrada o pagada." });
      }

      const { reason } = req.body;
      const previousOcaId = entry.oca_id;

      // Si la hora está enganchada a una OCA (sin importar su estado), se desengancha: la
      // línea del remito queda como snapshot manual (no se toca el resto de la OCA, ya
      // presentada/aprobada al cliente), y la hora queda libre para poder anularse.
      if (previousOcaId) {
        await db.OcaLine.update(
          { time_entry_id: null },
          { where: { oca_id: previousOcaId, time_entry_id: entry.id }, transaction }
        );
      }

      await entry.update(
        {
          status: "voided",
          voided_by: req.user.id,
          voided_at: new Date(),
          void_reason: reason || null,
          oca_id: null,
        },
        { transaction }
      );

      if (previousOcaId) {
        await recordAudit(
          {
            entityType: "TimeEntry",
            entityId: entry.id,
            action: "update",
            fieldChanged: "oca_id",
            previousValue: previousOcaId,
            newValue: null,
            context: { reason: "void_desde_oca_enganchada", void_reason: reason || null },
            userId: req.user.id,
          },
          transaction
        );
      }

      await transaction.commit();
      return res.status(200).json({ data: entry });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  approve: async (req, res) => {
    try {
      const entry = await db.TimeEntry.findByPk(req.params.id);
      if (!entry) return res.status(404).json({ error: "Registro no encontrado." });
      if (entry.status !== "pending") return res.status(400).json({ error: "Solo se pueden aprobar registros pendientes." });

      await entry.update({
        status: "approved",
        approved_by: req.user.id,
        approved_at: new Date(),
      });

      return res.status(200).json({ data: entry });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};
