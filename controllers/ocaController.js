const { sendServerError } = require("../helpers/httpErrors");
const { Op } = require("sequelize");
const db = require("../models");
const { liveInvoicesByOca } = require("../services/ocaBillingService");
const { uploadToR2, userHasPermission } = require("../helpers");
const { notifyOcaBudgetPending } = require("../helpers/ocaBudgetNotice");
const { computeOcaMaterialsTotal } = require("../helpers/ocaMaterialsTotal");

/**
 * Valor de referencia de la hora por cliente para presupuestos de OCA de horas hombre —
 * implementación paralela e independiente de syncClientItemRate (budgetController.js), a
 * propósito: es un concepto de precio distinto que no debe mezclarse ni compartir tabla con las
 * tarifas de Presupuestos de obra (ClientItemRate/BudgetItemType).
 */
async function syncOcaClientRate(clientId, hourlyRate, userId, ocaType, vehicleId, transaction) {
  if (!clientId || !hourlyRate || hourlyRate <= 0) return;

  const existing = await db.OcaClientRate.findOne({ where: { client_id: clientId, oca_type: ocaType, vehicle_id: vehicleId }, transaction });
  const changed = !existing || parseFloat(existing.hourly_rate) !== parseFloat(hourlyRate);
  if (!changed) return;

  await db.OcaClientRateHistory.create({
    client_id: clientId,
    oca_type: ocaType,
    vehicle_id: vehicleId,
    hourly_rate: hourlyRate,
    changed_by: userId,
  }, { transaction });

  if (existing) {
    await existing.update({ hourly_rate: hourlyRate, updated_by: userId }, { transaction });
  } else {
    await db.OcaClientRate.create({
      client_id: clientId,
      oca_type: ocaType,
      vehicle_id: vehicleId,
      hourly_rate: hourlyRate,
      updated_by: userId,
    }, { transaction });
  }
}

/**
 * Auto-generates a unique OCA number like OCA-2026-001
 */
async function generateOcaNumber() {
  const year = new Date().getFullYear();
  const prefix = `OCA-${year}-`;

  const lastOca = await db.Oca.findOne({
    where: { number: { [Op.like]: `${prefix}%` } },
    order: [["number", "DESC"]],
    paranoid: false,
  });

  let seq = 1;
  if (lastOca && lastOca.number) {
    const lastSeq = parseInt(lastOca.number.replace(prefix, ""), 10);
    if (!isNaN(lastSeq)) seq = lastSeq + 1;
  }

  return `${prefix}${String(seq).padStart(3, "0")}`;
}

module.exports = {
  getAll: async (req, res) => {
    try {
      const { client_id, supervisor_id, project_id, status, type, include_anuladas } = req.query;
      const where = {};

      if (client_id) where.client_id = client_id;
      if (supervisor_id) where.supervisor_id = supervisor_id;
      if (project_id) where.project_id = project_id;
      if (status) {
        where.status = status;
      } else if (include_anuladas !== "true") {
        where.status = { [Op.ne]: "anulado" };
      }
      if (type) where.type = type;

      const ocas = await db.Oca.findAll({
        where,
        include: [
          { model: db.Client, as: "client", attributes: ["id", "razonSocial"] },
          { model: db.ClientSupervisor, as: "supervisor", attributes: ["id", "name", "lastname", "email", "phone"] },
          { model: db.Project, as: "project", attributes: ["id", "name", "code", "plant_id"], include: [{ model: db.Plant, as: "plant", attributes: ["id", "name", "address"] }] },
          {
            model: db.OcaLine,
            as: "lines",
            include: [
              { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] },
              { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate", "type"] },
              { model: db.Project, as: "project", attributes: ["id", "name", "code"], include: [{ model: db.Plant, as: "plant", attributes: ["id", "name"] }] },
            ],
          },
          {
            model: db.Oca,
            as: "sourceOca",
            attributes: ["id", "number"],
          },
          {
            model: db.OcaStatusLog,
            as: "logs",
            include: [{ model: db.User, as: "changedByUser", attributes: ["id", "name", "lastname"] }],
          },
          {
            model: db.OcaMaterialItem,
            as: "materialItems",
            include: [
              { model: db.Material, as: "material", attributes: ["id", "description"] },
              { model: db.MaterialUnit, as: "materialUnit", attributes: ["id", "label"] },
            ],
          },
        ],
        order: [["created_at", "DESC"]],
      });

      // Factura vigente que cobra cada OCA (FLOWS.md §74), para no facturarla dos veces. Solo número y estado: no es parte de los permisos de Facturación.
      const billed = await liveInvoicesByOca(ocas.map((o) => o.id));
      const data = ocas.map((oca) => {
        const invoice = billed.get(oca.id);
        const materials = computeOcaMaterialsTotal(oca.toJSON());
        return { ...oca.toJSON(), materials_margin: materials.margin, materials_total: materials.total, billed_invoice: invoice ? { id: invoice.id, cbte_tipo: invoice.cbte_tipo, pos_number: invoice.pos_number, number: invoice.number, arca_status: invoice.arca_status } : null };
      });

      return res.status(200).json({ count: data.length, data });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  getPendingEntries: async (req, res) => {
    try {
      const { client_id, type } = req.query;

      if (!client_id) {
        return res.status(400).json({ error: "El client_id es requerido." });
      }
      if (!type || !["man_hours", "crane_hours"].includes(type)) {
        return res.status(400).json({ error: "El tipo de OCA (type: man_hours|crane_hours) es requerido y debe ser válido." });
      }

      // We want to fetch approved TimeEntries that belong to projects of the client
      // where is_plant_hours = true and oca_id is null
      const isCraneType = type === "crane_hours";

      const conceptInclude = {
        model: db.PayrollConcept,
        as: "concept",
        attributes: ["id", "name", "code", "is_crane_hours"],
      };

      if (isCraneType) {
        conceptInclude.where = { is_crane_hours: true };
        conceptInclude.required = true;
      } else {
        conceptInclude.required = false;
      }

      const entries = await db.TimeEntry.findAll({
        where: {
          generates_oca: true,
          oca_id: null,
          status: "approved",
        },
        include: [
          {
            model: db.Project,
            as: "project",
            where: { client_id },
            attributes: ["id", "name", "code", "plant_id"],
            include: [{ model: db.Plant, as: "plant", attributes: ["id", "name"] }],
          },
          conceptInclude,
          { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] },
          { model: db.ClientSupervisor, as: "supervisor", attributes: ["id", "name", "lastname"] },
          { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate", "type"] },
        ],
        order: [["date", "ASC"], ["check_in", "ASC"]],
      });

      // Horas de grúa no aplican a un remito de horas hombre: ya se facturan en el remito de grúa.
      const filteredEntries = isCraneType
        ? entries
        : entries.filter((e) => !(e.concept && e.concept.is_crane_hours));

      return res.status(200).json({ count: filteredEntries.length, data: filteredEntries });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  create: async (req, res) => {
    const { type, client_id, time_entry_ids, notes, project_id, supervisor_id } = req.body;

    if (!type || !["man_hours", "crane_hours"].includes(type)) {
      return res.status(400).json({ error: "Tipo de OCA inválido." });
    }
    if (!client_id) {
      return res.status(400).json({ error: "client_id es requerido." });
    }

    const hasEntries = time_entry_ids && Array.isArray(time_entry_ids) && time_entry_ids.length > 0;
    if (!hasEntries) {
      if (type === "man_hours") {
        return res.status(400).json({ error: "Debe seleccionar al menos un registro de horas para generar un remito de horas hombre." });
      }
    }

    const transaction = await db.sequelize.transaction();

    try {
      let finalSupervisorId = supervisor_id || null;
      let finalProjectId = project_id || null;
      let entries = [];

      if (hasEntries) {
        // 1. Fetch and validate TimeEntries
        entries = await db.TimeEntry.findAll({
          where: {
            id: { [Op.in]: time_entry_ids },
          },
          include: [
            { model: db.Project, as: "project", attributes: ["id", "client_id", "plant_id"] },
            { model: db.PayrollConcept, as: "concept", attributes: ["id", "is_crane_hours"] },
          ],
          transaction,
        });

        if (entries.length !== time_entry_ids.length) {
          await transaction.rollback();
          return res.status(400).json({ error: "Uno o más registros de horas seleccionados no existen." });
        }

        let supervisor_id_resolved = null;
        let project_id_resolved = null;

        for (const entry of entries) {
          if (!entry.project || entry.project.client_id !== parseInt(client_id)) {
            await transaction.rollback();
            return res.status(400).json({ error: "Uno o más registros de horas no pertenecen al cliente seleccionado." });
          }
          if (entry.status !== "approved") {
            await transaction.rollback();
            return res.status(400).json({ error: "Solo se pueden facturar registros de horas aprobados." });
          }
          if (entry.oca_id) {
            await transaction.rollback();
            return res.status(400).json({ error: "Uno o más registros de horas ya están asignados a otra OCA." });
          }
          if (!entry.generates_oca || !entry.supervisor_id) {
            await transaction.rollback();
            return res.status(400).json({ error: "Los registros seleccionados deben tener generación de OCA habilitada y un supervisor asignado." });
          }

          const isCraneConcept = entry.concept && entry.concept.is_crane_hours;
          if (type === "crane_hours" && !isCraneConcept) {
            await transaction.rollback();
            return res.status(400).json({ error: "Para una OCA de grúa, todos los registros deben corresponder a horas de grúa." });
          }
          if (type === "man_hours" && isCraneConcept) {
            await transaction.rollback();
            return res.status(400).json({ error: "Para una OCA de horas hombre, ningún registro puede corresponder a horas de grúa (ya facturadas en el remito de grúa)." });
          }

          // Grouping Validations
          if (type === "man_hours") {
            if (supervisor_id_resolved === null) {
              supervisor_id_resolved = entry.supervisor_id;
            } else if (supervisor_id_resolved !== entry.supervisor_id) {
              await transaction.rollback();
              return res.status(400).json({ error: "Todos los registros de horas seleccionados deben pertenecer al mismo Supervisor para agrupar por horas hombre." });
            }
          } else if (type === "crane_hours") {
            if (project_id_resolved === null) {
              project_id_resolved = entry.project_id;
            } else if (project_id_resolved !== entry.project_id) {
              await transaction.rollback();
              return res.status(400).json({ error: "Todos los registros de grúa seleccionados deben pertenecer al mismo Proyecto para agrupar por horas grúa." });
            }
          }
        }

        finalSupervisorId = type === "man_hours" ? supervisor_id_resolved : entries[0].supervisor_id;
        finalProjectId = type === "crane_hours" ? project_id_resolved : entries[0].project_id;
      }

      // 2. Generate OCA number
      const number = await generateOcaNumber();

      // 3. Create Oca
      const oca = await db.Oca.create(
        {
          number,
          type,
          date: new Date(),
          client_id,
          supervisor_id: finalSupervisorId,
          project_id: finalProjectId,
          status: "pendiente",
          notes,
        },
        { transaction }
      );

      // 4. Create OcaLines (snapshots) and update TimeEntries bypassing PayPeriod guard
      if (hasEntries) {
        for (const entry of entries) {
          await db.OcaLine.create(
            {
              oca_id: oca.id,
              time_entry_id: entry.id,
              employee_id: entry.employee_id,
              project_id: entry.project_id,
              vehicle_id: entry.vehicle_id,
              date: entry.date,
              check_in: entry.check_in,
              check_out: entry.check_out,
              regular_hours: entry.regular_hours,
              overtime_50_hours: entry.overtime_50_hours,
              overtime_100_hours: entry.overtime_100_hours,
              type,
              task: entry.notes || null,
              notes: entry.notes,
            },
            { transaction }
          );

          // Bypass any timeEntry update logic / hooks using direct query
          await db.TimeEntry.update(
            { oca_id: oca.id },
            { where: { id: entry.id }, transaction }
          );
        }
      }

      // 5. Create Status Log
      await db.OcaStatusLog.create(
        {
          oca_id: oca.id,
          from_status: null,
          to_status: "pendiente",
          changed_by: req.user.id,
          notes: "Creación de OCA",
        },
        { transaction }
      );

      await transaction.commit();
      
      const fullOca = await db.Oca.findByPk(oca.id, {
        include: [
          { model: db.Client, as: "client", attributes: ["id", "razonSocial"] },
          { model: db.ClientSupervisor, as: "supervisor", attributes: ["id", "name", "lastname"] },
          { model: db.Project, as: "project", attributes: ["id", "name", "code"] },
          { model: db.OcaLine, as: "lines" },
        ],
      });

      return res.status(201).json({ data: fullOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  present: async (req, res) => {
    const { id } = req.params;
    try {
      const oca = await db.Oca.findByPk(id);
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (oca.status !== "pendiente") {
        return res.status(400).json({ error: "Solo se pueden presentar OCAs en estado pendiente." });
      }

      await db.sequelize.transaction(async (transaction) => {
        await oca.update({ status: "presentado" }, { transaction });
        await db.OcaStatusLog.create(
          {
            oca_id: oca.id,
            from_status: "pendiente",
            to_status: "presentado",
            changed_by: req.user.id,
            notes: "OCA presentada al supervisor",
          },
          { transaction }
        );
      });

      return res.status(200).json({ message: "OCA presentada correctamente.", status: "presentado" });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  approve: async (req, res) => {
    const { id } = req.params;
    const file = req.file;
    const { requires_budget } = req.body;

    try {
      const oca = await db.Oca.findByPk(id);
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (oca.status !== "presentado" && oca.status !== "aprobado") {
        return res.status(400).json({ error: "Solo se pueden aprobar OCAs presentadas o actualizar OCAs aprobadas." });
      }

      let approved_img_url = oca.approved_img_url;
      if (file) {
        const folder = `ocas/${oca.id}`;
        approved_img_url = await uploadToR2(file, folder);
      }

      const isAlreadyApproved = oca.status === "aprobado";

      await db.sequelize.transaction(async (transaction) => {
        await oca.update(
          {
            status: "aprobado",
            approved_img_url,
            approved_at: oca.approved_at || new Date(),
            approved_by: oca.approved_by || req.user.id,
            requires_budget: requires_budget !== undefined
              ? (requires_budget === "true" || requires_budget === true)
              : oca.requires_budget,
          },
          { transaction }
        );

        if (!isAlreadyApproved) {
          await db.OcaStatusLog.create(
            {
              oca_id: oca.id,
              from_status: "presentado",
              to_status: "aprobado",
              changed_by: req.user.id,
              notes: "OCA aprobada con firma digital/física",
            },
            { transaction }
          );
        }
      });

      // Post-commit y sin await: si quedó marcada como "requiere presupuesto", avisarle a quien
      // tiene que armarlo (FLOWS.md flujo 38).
      await oca.reload();
      notifyOcaBudgetPending(oca, req.user.id);

      return res.status(200).json({ message: "OCA aprobada correctamente.", status: "aprobado", approved_img_url });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  reject: async (req, res) => {
    const { id } = req.params;
    const { rejection_reason } = req.body;

    if (!rejection_reason) {
      return res.status(400).json({ error: "El motivo del rechazo es obligatorio." });
    }

    try {
      const oca = await db.Oca.findByPk(id);
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (!["presentado", "aprobado"].includes(oca.status)) {
        return res.status(400).json({ error: "Solo se pueden rechazar OCAs presentadas, o aprobadas cuando se rechaza su presupuesto." });
      }

      // Si venía de "aprobado", el rechazo es del presupuesto (administración objetó las horas
      // declaradas) — rechaza toda la OCA igual que un rechazo del supervisor, para reusar el
      // mismo mecanismo de corrección (correct()) que ya desvincula y permite reeditar las horas.
      const wasApproved = oca.status === "aprobado";
      const previousStatus = oca.status;

      await db.sequelize.transaction(async (transaction) => {
        await oca.update(
          {
            status: "rechazado",
            rejected_at: new Date(),
            rejected_by: req.user.id,
            rejection_reason,
          },
          { transaction }
        );

        await db.OcaStatusLog.create(
          {
            oca_id: oca.id,
            from_status: previousStatus,
            to_status: "rechazado",
            changed_by: req.user.id,
            notes: wasApproved
              ? `Presupuesto rechazado por administración — OCA reabierta para corrección. Motivo: ${rejection_reason}`
              : `OCA rechazada. Motivo: ${rejection_reason}`,
          },
          { transaction }
        );
      });

      return res.status(200).json({ message: "OCA rechazada correctamente.", status: "rechazado" });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  correct: async (req, res) => {
    const { id } = req.params;
    const transaction = await db.sequelize.transaction();

    try {
      const rejectedOca = await db.Oca.findByPk(id, {
        include: [{ model: db.OcaLine, as: "lines" }],
        transaction,
      });

      if (!rejectedOca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (rejectedOca.status !== "rechazado") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden corregir OCAs que se encuentren en estado rechazado." });
      }

      // 1. Create a new OCA (Corrected duplicate)
      const newNumber = await generateOcaNumber();
      const newOca = await db.Oca.create(
        {
          number: newNumber,
          type: rejectedOca.type,
          date: new Date(),
          client_id: rejectedOca.client_id,
          supervisor_id: rejectedOca.supervisor_id,
          project_id: rejectedOca.project_id,
          status: "pendiente",
          source_oca_id: rejectedOca.id,
          notes: `Corrección de OCA rechazada: ${rejectedOca.number}`,
          // Se hereda si hacía falta presupuesto — todo lo demás de presupuesto (hourly_rate,
          // budget_status, etc.) queda en blanco a propósito, es un presupuesto nuevo.
          requires_budget: rejectedOca.requires_budget,
        },
        { transaction }
      );

      // 2. Duplicate lines desassociated (time_entry_id = null)
      for (const line of rejectedOca.lines) {
        await db.OcaLine.create(
          {
            oca_id: newOca.id,
            time_entry_id: null, // Fully desassociated, allows free editing!
            employee_id: line.employee_id,
            project_id: line.project_id,
            vehicle_id: line.vehicle_id,
            date: line.date,
            check_in: line.check_in,
            check_out: line.check_out,
            regular_hours: line.regular_hours,
            overtime_50_hours: line.overtime_50_hours,
            overtime_100_hours: line.overtime_100_hours,
            type: line.type,
            task: line.task,
            notes: line.notes,
          },
          { transaction }
        );
      }

      // 3. Original TimeEntries are intentionally left pointing at the rejected OCA
      // (oca_id is NOT cleared) so they don't reappear as "pending" and risk being
      // double-counted elsewhere — their hours now live as desassociated lines on newOca.

      // 4. Mark rejected OCA as corrected/anulada by editing notes or keeping it as is
      await rejectedOca.update(
        { notes: `${rejectedOca.notes || ""}\n[Corregida y reemplazada por ${newOca.number}]` },
        { transaction }
      );

      // 5. Create audit logs
      await db.OcaStatusLog.create(
        {
          oca_id: rejectedOca.id,
          from_status: "rechazado",
          to_status: "rechazado",
          changed_by: req.user.id,
          notes: `OCA corregida por nueva OCA: ${newOca.number}`,
        },
        { transaction }
      );

      await db.OcaStatusLog.create(
        {
          oca_id: newOca.id,
          from_status: null,
          to_status: "pendiente",
          changed_by: req.user.id,
          notes: `Creada como duplicado corregido de ${rejectedOca.number}. Horas desvinculadas para edición.`,
        },
        { transaction }
      );

      await transaction.commit();

      const fullOca = await db.Oca.findByPk(newOca.id, {
        include: [
          { model: db.Client, as: "client", attributes: ["id", "razonSocial"] },
          { model: db.ClientSupervisor, as: "supervisor", attributes: ["id", "name", "lastname"] },
          { model: db.OcaLine, as: "lines" },
        ],
      });

      return res.status(201).json({
        message: "OCA duplicada y desvinculada para libre corrección.",
        data: fullOca,
      });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  updateLines: async (req, res) => {
    const { id } = req.params;
    const { lines } = req.body;

    if (!Array.isArray(lines)) {
      return res.status(400).json({ error: "lines debe ser un array." });
    }

    try {
      const oca = await db.Oca.findByPk(id);
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (oca.status !== "pendiente") {
        return res.status(400).json({ error: "Solo se pueden editar líneas de una OCA en estado pendiente." });
      }

      await db.sequelize.transaction(async (transaction) => {
        for (const lineUpdate of lines) {
          const { id: lineId, task, regular_hours, overtime_50_hours, overtime_100_hours, check_in, check_out, date } = lineUpdate;
          const ocaLine = await db.OcaLine.findOne({
            where: { id: lineId, oca_id: oca.id },
            transaction,
          });

          if (ocaLine) {
            const updates = {};
            if (task !== undefined) updates.task = task;
            
            // Allow full editing of hours/times ONLY if the line has no time_entry_id (i.e. is corrected/desassociated)
            if (!ocaLine.time_entry_id) {
              if (regular_hours !== undefined) updates.regular_hours = regular_hours;
              if (overtime_50_hours !== undefined) updates.overtime_50_hours = overtime_50_hours;
              if (overtime_100_hours !== undefined) updates.overtime_100_hours = overtime_100_hours;
              if (check_in !== undefined) updates.check_in = check_in;
              if (check_out !== undefined) updates.check_out = check_out;
              if (date !== undefined) updates.date = date;
            }

            await ocaLine.update(updates, { transaction });
          }
        }
      });

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [
          {
            model: db.OcaLine,
            as: "lines",
            include: [
              { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] },
              { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate"] },
            ],
          },
        ],
      });

      return res.status(200).json({ message: "Líneas actualizadas correctamente.", data: updatedOca });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  addEntries: async (req, res) => {
    const { id } = req.params;
    const { time_entry_ids } = req.body;

    if (!Array.isArray(time_entry_ids) || time_entry_ids.length === 0) {
      return res.status(400).json({ error: "Debe proveer un array time_entry_ids." });
    }

    const transaction = await db.sequelize.transaction();

    try {
      const oca = await db.Oca.findByPk(id, { transaction });
      if (!oca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (oca.status !== "pendiente") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden agregar registros a una OCA en estado pendiente." });
      }
      // Permite agregar registros tanto en OCAs normales como corregidas

      const entries = await db.TimeEntry.findAll({
        where: { id: { [Op.in]: time_entry_ids } },
        include: [
          { model: db.Project, as: "project", attributes: ["id", "client_id"] },
          { model: db.PayrollConcept, as: "concept", attributes: ["id", "is_crane_hours"] },
        ],
        transaction,
      });

      for (const entry of entries) {
        if (entry.project.client_id !== oca.client_id) {
          await transaction.rollback();
          return res.status(400).json({ error: `El registro de horas ${entry.id} no pertenece al cliente de la OCA.` });
        }
        if (entry.oca_id) {
          await transaction.rollback();
          return res.status(400).json({ error: `El registro de horas ${entry.id} ya está asignado a otra OCA.` });
        }
        if (entry.status !== "approved") {
          await transaction.rollback();
          return res.status(400).json({ error: `El registro de horas ${entry.id} no está aprobado.` });
        }

        const isCraneConcept = entry.concept && entry.concept.is_crane_hours;
        if (oca.type === "man_hours") {
          if (isCraneConcept) {
            await transaction.rollback();
            return res.status(400).json({ error: "No se pueden agregar horas de grúa a una OCA de horas hombre." });
          }
          if (entry.supervisor_id !== oca.supervisor_id) {
            await transaction.rollback();
            return res.status(400).json({ error: "El registro no coincide con el supervisor de la OCA." });
          }
        } else if (oca.type === "crane_hours") {
          if (entry.project_id !== oca.project_id) {
            await transaction.rollback();
            return res.status(400).json({ error: "El registro no coincide con el proyecto de la OCA de grúa." });
          }
          if (!isCraneConcept) {
            await transaction.rollback();
            return res.status(400).json({ error: "No se pueden agregar horas hombre a una OCA de grúas." });
          }
        }

        await db.OcaLine.create(
          {
            oca_id: oca.id,
            time_entry_id: entry.id,
            employee_id: entry.employee_id,
            project_id: entry.project_id,
            vehicle_id: entry.vehicle_id,
            date: entry.date,
            check_in: entry.check_in,
            check_out: entry.check_out,
            regular_hours: entry.regular_hours,
            overtime_50_hours: entry.overtime_50_hours,
            overtime_100_hours: entry.overtime_100_hours,
            type: oca.type,
            notes: entry.notes,
          },
          { transaction }
        );

        await db.TimeEntry.update(
          { oca_id: oca.id },
          { where: { id: entry.id }, transaction }
        );
      }

      await transaction.commit();

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [{ model: db.OcaLine, as: "lines" }],
      });

      return res.status(200).json({ message: "Registros agregados correctamente.", data: updatedOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  removeEntries: async (req, res) => {
    const { id } = req.params;
    const { time_entry_ids } = req.body;

    if (!Array.isArray(time_entry_ids) || time_entry_ids.length === 0) {
      return res.status(400).json({ error: "Debe proveer un array time_entry_ids." });
    }

    const transaction = await db.sequelize.transaction();

    try {
      const oca = await db.Oca.findByPk(id, { transaction });
      if (!oca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (oca.status !== "pendiente") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden quitar registros de una OCA en estado pendiente." });
      }
      // Permite quitar registros tanto en OCAs normales como corregidas

      // Check if they are actually in this OCA
      const count = await db.OcaLine.count({
        where: {
          oca_id: oca.id,
          time_entry_id: { [Op.in]: time_entry_ids },
        },
        transaction,
      });

      if (count !== time_entry_ids.length) {
        await transaction.rollback();
        return res.status(400).json({ error: "Uno o más registros seleccionados no pertenecen a esta OCA." });
      }

      // 1. Delete OcaLines
      await db.OcaLine.destroy({
        where: {
          oca_id: oca.id,
          time_entry_id: { [Op.in]: time_entry_ids },
        },
        transaction,
      });

      // 2. Clear oca_id in TimeEntries
      await db.TimeEntry.update(
        { oca_id: null },
        {
          where: { id: { [Op.in]: time_entry_ids } },
          transaction,
        }
      );

      await transaction.commit();

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [{ model: db.OcaLine, as: "lines" }],
      });

      return res.status(200).json({ message: "Registros eliminados correctamente.", data: updatedOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  addLine: async (req, res) => {
    const { id } = req.params;
    const {
      employee_id,
      project_id,
      vehicle_id,
      date,
      check_in,
      check_out,
      regular_hours,
      overtime_50_hours,
      overtime_100_hours,
      task,
      notes
    } = req.body;

    const transaction = await db.sequelize.transaction();
    try {
      const oca = await db.Oca.findByPk(id, { transaction });
      if (!oca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (oca.status !== "pendiente") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden agregar líneas a una OCA en estado pendiente." });
      }

      // Validate project_id is provided (required for OcaLine)
      const resolvedProjectId = project_id || oca.project_id;
      if (!resolvedProjectId) {
        await transaction.rollback();
        return res.status(400).json({ error: "Debe seleccionar un proyecto para la línea." });
      }

      // Create new OcaLine
      const newLine = await db.OcaLine.create(
        {
          oca_id: oca.id,
          time_entry_id: null, // manual line
          employee_id: employee_id || null,
          project_id: resolvedProjectId,
          vehicle_id: vehicle_id || null,
          date,
          check_in: check_in || null,
          check_out: check_out || null,
          regular_hours: regular_hours || 0,
          overtime_50_hours: overtime_50_hours || 0,
          overtime_100_hours: overtime_100_hours || 0,
          type: oca.type,
          task: task || null,
          notes: notes || null,
        },
        { transaction }
      );

      await transaction.commit();

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [
          {
            model: db.OcaLine,
            as: "lines",
            include: [
              { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] },
              { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate"] },
            ],
          }
        ],
      });

      return res.status(201).json({ message: "Línea agregada correctamente.", data: updatedOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  replaceLine: async (req, res) => {
    const { id, lineId } = req.params;
    const {
      employee_id,
      project_id,
      vehicle_id,
      date,
      check_in,
      check_out,
      regular_hours,
      overtime_50_hours,
      overtime_100_hours,
      task,
      notes,
    } = req.body;

    const transaction = await db.sequelize.transaction();
    try {
      const oca = await db.Oca.findByPk(id, { transaction });
      if (!oca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (oca.status !== "pendiente") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden editar líneas de una OCA en estado pendiente." });
      }

      const originalLine = await db.OcaLine.findOne({
        where: { id: lineId, oca_id: oca.id },
        transaction,
      });

      if (!originalLine) {
        await transaction.rollback();
        return res.status(404).json({ error: "Línea de OCA no encontrada." });
      }

      const resolvedProjectId = project_id || originalLine.project_id;
      if (!resolvedProjectId) {
        await transaction.rollback();
        return res.status(400).json({ error: "Debe seleccionar un proyecto para la línea." });
      }

      // Create the edited replacement, fully desassociated (allows free editing of hours)
      await db.OcaLine.create(
        {
          oca_id: oca.id,
          time_entry_id: null,
          employee_id: employee_id !== undefined ? employee_id : originalLine.employee_id,
          project_id: resolvedProjectId,
          vehicle_id: vehicle_id !== undefined ? vehicle_id : originalLine.vehicle_id,
          date: date !== undefined ? date : originalLine.date,
          check_in: check_in !== undefined ? check_in : originalLine.check_in,
          check_out: check_out !== undefined ? check_out : originalLine.check_out,
          regular_hours: regular_hours !== undefined ? regular_hours : originalLine.regular_hours,
          overtime_50_hours: overtime_50_hours !== undefined ? overtime_50_hours : originalLine.overtime_50_hours,
          overtime_100_hours: overtime_100_hours !== undefined ? overtime_100_hours : originalLine.overtime_100_hours,
          type: oca.type,
          task: task !== undefined ? task : originalLine.task,
          notes: notes !== undefined ? notes : originalLine.notes,
        },
        { transaction }
      );

      // Remove the original line WITHOUT freeing its TimeEntry (oca_id stays set),
      // so it never reappears as a "pending" entry available to be re-added elsewhere.
      await originalLine.destroy({ transaction });

      await transaction.commit();

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [
          {
            model: db.OcaLine,
            as: "lines",
            include: [
              { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] },
              { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate"] },
            ],
          },
        ],
      });

      return res.status(200).json({ message: "Línea editada correctamente.", data: updatedOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  removeLine: async (req, res) => {
    const { id, lineId } = req.params;
    const transaction = await db.sequelize.transaction();
    try {
      const oca = await db.Oca.findByPk(id, { transaction });
      if (!oca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (oca.status !== "pendiente") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden quitar líneas de una OCA en estado pendiente." });
      }

      const line = await db.OcaLine.findOne({
        where: { id: lineId, oca_id: oca.id },
        transaction,
      });

      if (!line) {
        await transaction.rollback();
        return res.status(404).json({ error: "Línea de OCA no encontrada." });
      }

      // If it has a time_entry_id, free the TimeEntry
      if (line.time_entry_id) {
        await db.TimeEntry.update(
          { oca_id: null },
          { where: { id: line.time_entry_id }, transaction }
        );
      }

      await line.destroy({ transaction });

      await transaction.commit();

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [
          {
            model: db.OcaLine,
            as: "lines",
            include: [
              { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] },
              { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate"] },
            ],
          }
        ],
      });

      return res.status(200).json({ message: "Línea eliminada correctamente.", data: updatedOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  addMaterialItem: async (req, res) => {
    const { id } = req.params;
    const { material_id, description, quantity, material_unit_id, notes } = req.body;

    const transaction = await db.sequelize.transaction();
    try {
      const oca = await db.Oca.findByPk(id, { transaction });
      if (!oca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (oca.type !== "man_hours") {
        await transaction.rollback();
        return res.status(400).json({ error: "Los materiales solo se pueden cargar en OCAs de horas hombre." });
      }
      if (oca.status !== "pendiente") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden agregar materiales a una OCA en estado pendiente." });
      }
      if (!description || !quantity || !material_unit_id) {
        await transaction.rollback();
        return res.status(400).json({ error: "Descripción, cantidad y unidad son obligatorios." });
      }

      await db.OcaMaterialItem.create(
        {
          oca_id: oca.id,
          material_id: material_id || null,
          description,
          quantity,
          material_unit_id,
          notes: notes || null,
        },
        { transaction }
      );

      await transaction.commit();

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [
          {
            model: db.OcaMaterialItem,
            as: "materialItems",
            include: [
              { model: db.Material, as: "material", attributes: ["id", "description"] },
              { model: db.MaterialUnit, as: "materialUnit", attributes: ["id", "label"] },
            ],
          },
        ],
      });

      return res.status(201).json({ message: "Material agregado correctamente.", data: updatedOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  removeMaterialItem: async (req, res) => {
    const { id, itemId } = req.params;

    const transaction = await db.sequelize.transaction();
    try {
      const oca = await db.Oca.findByPk(id, { transaction });
      if (!oca) {
        await transaction.rollback();
        return res.status(404).json({ error: "OCA no encontrada." });
      }
      if (oca.status !== "pendiente") {
        await transaction.rollback();
        return res.status(400).json({ error: "Solo se pueden quitar materiales de una OCA en estado pendiente." });
      }

      const item = await db.OcaMaterialItem.findOne({
        where: { id: itemId, oca_id: oca.id },
        transaction,
      });

      if (!item) {
        await transaction.rollback();
        return res.status(404).json({ error: "Material no encontrado." });
      }

      await item.destroy({ transaction });

      await transaction.commit();

      const updatedOca = await db.Oca.findByPk(oca.id, {
        include: [
          {
            model: db.OcaMaterialItem,
            as: "materialItems",
            include: [
              { model: db.Material, as: "material", attributes: ["id", "description"] },
              { model: db.MaterialUnit, as: "materialUnit", attributes: ["id", "label"] },
            ],
          },
        ],
      });

      return res.status(200).json({ message: "Material eliminado correctamente.", data: updatedOca });
    } catch (error) {
      await transaction.rollback();
      return sendServerError(res, error);
    }
  },

  annul: async (req, res) => {
    const { id } = req.params;
    const { reason } = req.body;

    try {
      const oca = await db.Oca.findByPk(id, {
        include: [{ model: db.OcaLine, as: "lines" }],
      });
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });

      // Solo se puede anular desde pendiente o presentado
      if (!["pendiente", "presentado"].includes(oca.status)) {
        return res.status(400).json({ error: "Solo se pueden anular OCAs en estado pendiente o presentado." });
      }

      await db.sequelize.transaction(async (transaction) => {
        const previousStatus = oca.status;

        // 1. Cambiar status a anulado
        await oca.update({ status: "anulado" }, { transaction });

        // 2. Liberar TimeEntries vinculados (oca_id -> null)
        const entryIds = oca.lines
          .filter((l) => l.time_entry_id)
          .map((l) => l.time_entry_id);

        if (entryIds.length > 0) {
          await db.TimeEntry.update(
            { oca_id: null },
            { where: { id: { [Op.in]: entryIds } }, transaction }
          );
        }

        // 3. Log de auditoría
        await db.OcaStatusLog.create(
          {
            oca_id: oca.id,
            from_status: previousStatus,
            to_status: "anulado",
            changed_by: req.user.id,
            notes: reason || "Anulación de OCA",
          },
          { transaction }
        );
      });

      const updatedOca = await db.Oca.findByPk(id, {
        include: [
          { model: db.Client, as: "client", attributes: ["id", "razonSocial"] },
          { model: db.ClientSupervisor, as: "supervisor", attributes: ["id", "name", "lastname"] },
          { model: db.Project, as: "project", attributes: ["id", "name", "code"] },
          {
            model: db.OcaLine,
            as: "lines",
            include: [
              { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] },
              { model: db.Vehicle, as: "vehicle", attributes: ["id", "brand", "model", "plate"] },
            ],
          },
        ],
      });

      return res.status(200).json({ message: "OCA anulada correctamente.", data: updatedOca });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Valor de referencia de la hora para el "presupuesto" que arma el cliente a partir del
  // remito — concepto separado del de Presupuestos de obra (ver syncOcaClientRate arriba).
  // Gateado por budget_prices_read, igual criterio que clientItemRateController.js.
  // man_hours: un único valor para toda la OCA (body: { hourly_rate }). crane_hours: la OCA
  // puede tener varios vehículos con precio distinto, así que se pide uno por vehículo (body:
  // { rates: [{ vehicle_id, hourly_rate }, ...] }) y se congela a nivel OcaLine, no en la OCA.
  setHourlyRate: async (req, res) => {
    if (!userHasPermission(req.user, "budget_prices_read")) {
      return res.status(403).json({ error: "No tiene permiso para cargar el valor de referencia de la OCA." });
    }
    const { id } = req.params;

    try {
      const oca = await db.Oca.findByPk(id, { include: [{ model: db.OcaLine, as: "lines" }] });
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (["presentado", "aprobado"].includes(oca.budget_status)) {
        return res.status(400).json({ error: "No se puede modificar el precio mientras el presupuesto está presentado o aprobado — rechazalo para poder corregir las horas." });
      }

      if (oca.type === "man_hours") {
        const { hourly_rate } = req.body;
        if (hourly_rate === undefined || hourly_rate === null || Number(hourly_rate) <= 0) {
          return res.status(400).json({ error: "El valor de la hora es obligatorio y debe ser mayor a cero." });
        }
        const rate = Number(hourly_rate);
        await db.sequelize.transaction(async (transaction) => {
          await oca.update(
            {
              hourly_rate: rate,
              budget_status: oca.budget_status || "pendiente",
            },
            { transaction }
          );
          await syncOcaClientRate(oca.client_id, rate, req.user.id, oca.type, null, transaction);
        });
        return res.status(200).json({ data: oca });
      }

      // crane_hours
      const { rates } = req.body;
      if (!Array.isArray(rates) || rates.length === 0) {
        return res.status(400).json({ error: "Hay que cargar un valor de referencia para cada vehículo de la OCA." });
      }
      const ratesByVehicle = new Map();
      for (const entry of rates) {
        const vehicleId = Number(entry?.vehicle_id);
        const rate = Number(entry?.hourly_rate);
        if (!vehicleId || !rate || rate <= 0) {
          return res.status(400).json({ error: "Cada vehículo necesita un valor de la hora mayor a cero." });
        }
        ratesByVehicle.set(vehicleId, rate);
      }

      const vehicleIdsInOca = Array.from(new Set(oca.lines.map((l) => l.vehicle_id).filter(Boolean)));
      const missing = vehicleIdsInOca.filter((vehicleId) => !ratesByVehicle.has(vehicleId));
      if (vehicleIdsInOca.length === 0 || missing.length > 0) {
        return res.status(400).json({ error: "Hay que cargar el valor de referencia de todos los vehículos de la OCA." });
      }

      await db.sequelize.transaction(async (transaction) => {
        for (const [vehicleId, rate] of ratesByVehicle) {
          await db.OcaLine.update(
            { hourly_rate: rate },
            { where: { oca_id: oca.id, vehicle_id: vehicleId }, transaction }
          );
          await syncOcaClientRate(oca.client_id, rate, req.user.id, oca.type, vehicleId, transaction);
        }
        if (!oca.budget_status) {
          await oca.update({ budget_status: "pendiente" }, { transaction });
        }
      });

      const updatedOca = await db.Oca.findByPk(id, { include: [{ model: db.OcaLine, as: "lines" }] });
      return res.status(200).json({ data: updatedOca });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Precio general de los materiales de la OCA (FLOWS.md §99): un solo valor para todos los materiales, con margen en % o en monto (misma idea que el margen de los
  // materiales de Presupuestos). Solo horas hombre y solo si la OCA tiene materiales cargados. Gateado por budget_prices_read, igual que el valor hora; no pasa por
  // syncOcaClientRate: es el precio de esta OCA puntual, no un valor de referencia del cliente.
  setMaterialsPrice: async (req, res) => {
    if (!userHasPermission(req.user, "budget_prices_read")) {
      return res.status(403).json({ error: "No tiene permiso para cargar el precio de los materiales de la OCA." });
    }
    const { id } = req.params;
    const { materials_cost, margin_type, margin_value } = req.body;

    try {
      const oca = await db.Oca.findByPk(id, { include: [{ model: db.OcaMaterialItem, as: "materialItems" }] });
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (oca.type !== "man_hours") {
        return res.status(400).json({ error: "El precio de materiales solo aplica a OCAs de horas hombre." });
      }
      if (oca.materialItems.length === 0) {
        return res.status(400).json({ error: "La OCA no tiene materiales cargados." });
      }
      if (["presentado", "aprobado"].includes(oca.budget_status)) {
        return res.status(400).json({ error: "No se puede modificar el precio mientras el presupuesto está presentado o aprobado — rechazalo para poder corregirlo." });
      }

      const cost = Number(materials_cost);
      if (materials_cost === undefined || materials_cost === null || materials_cost === "" || !Number.isFinite(cost) || cost <= 0) {
        return res.status(400).json({ error: "El precio de los materiales es obligatorio y debe ser mayor a cero." });
      }
      if (!["percent", "amount"].includes(margin_type)) {
        return res.status(400).json({ error: "El margen tiene que ser un porcentaje o un monto." });
      }
      const value = margin_value === undefined || margin_value === null || margin_value === "" ? 0 : Number(margin_value);
      if (!Number.isFinite(value) || value < 0) {
        return res.status(400).json({ error: "El margen no puede ser negativo." });
      }

      await oca.update({
        materials_cost: cost,
        materials_margin_type: margin_type,
        materials_margin_value: value,
        budget_status: oca.budget_status || "pendiente",
      });

      const updated = await db.Oca.findByPk(id, { include: [{ model: db.OcaMaterialItem, as: "materialItems" }] });
      const materials = computeOcaMaterialsTotal(updated.toJSON());
      return res.status(200).json({ data: { ...updated.toJSON(), materials_margin: materials.margin, materials_total: materials.total } });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Corrección "a posteriori" del flag requires_budget — por si quien aprobó se equivocó u
  // olvidó tildarlo. La hace quien ya puede aprobar remitos (ocas_update), no hace falta permiso
  // de precios: es una decisión sobre si esta OCA necesita presupuesto, no sobre el precio en sí.
  setRequiresBudget: async (req, res) => {
    const { id } = req.params;
    const { requires_budget } = req.body;

    if (requires_budget === undefined || requires_budget === null) {
      return res.status(400).json({ error: "requires_budget es obligatorio." });
    }

    try {
      const oca = await db.Oca.findByPk(id);
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (oca.status !== "aprobado") {
        return res.status(400).json({ error: "Solo aplica a OCAs ya aprobadas." });
      }

      await oca.update({ requires_budget: requires_budget === "true" || requires_budget === true });

      // Si recién ahora quedó marcada como "requiere presupuesto", avisa igual que al aprobar —
      // es justo el caso de "quien aprobó se olvidó de tildarlo" (FLOWS.md flujo 38).
      notifyOcaBudgetPending(oca, req.user.id);

      return res.status(200).json({ data: oca });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  presentBudget: async (req, res) => {
    if (!userHasPermission(req.user, "budget_prices_read")) {
      return res.status(403).json({ error: "No tiene permiso para presentar el presupuesto." });
    }
    const { id } = req.params;

    try {
      const oca = await db.Oca.findByPk(id, { include: [{ model: db.OcaLine, as: "lines" }, { model: db.OcaMaterialItem, as: "materialItems" }] });
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (!oca.requires_budget) {
        return res.status(400).json({ error: "Esta OCA no está marcada como que requiere presupuesto." });
      }
      if (!["pendiente", null].includes(oca.budget_status)) {
        return res.status(400).json({ error: "El presupuesto ya fue presentado." });
      }
      const priceLoaded = oca.type === "man_hours"
        ? !!oca.hourly_rate
        : oca.lines.some((l) => l.vehicle_id) && oca.lines.every((l) => !l.vehicle_id || !!l.hourly_rate);
      if (!priceLoaded) {
        return res.status(400).json({ error: "Cargá el valor de la hora antes de presentar el presupuesto." });
      }
      // Con materiales cargados, su precio también es obligatorio (FLOWS.md §99); sin materiales no se pide.
      if (oca.type === "man_hours" && oca.materialItems.length > 0 && !computeOcaMaterialsTotal(oca.toJSON()).priced) {
        return res.status(400).json({ error: "Cargá el precio de los materiales antes de presentar el presupuesto." });
      }

      await oca.update({ budget_status: "presentado" });
      return res.status(200).json({ data: oca });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  approveBudget: async (req, res) => {
    if (!userHasPermission(req.user, "budget_prices_read")) {
      return res.status(403).json({ error: "No tiene permiso para aprobar el presupuesto." });
    }
    const { id } = req.params;
    const { approved_by_supervisor_id } = req.body;

    try {
      const oca = await db.Oca.findByPk(id);
      if (!oca) return res.status(404).json({ error: "OCA no encontrada." });
      if (oca.budget_status !== "presentado") {
        return res.status(400).json({ error: "Solo se pueden aprobar presupuestos presentados." });
      }

      await oca.update({
        budget_status: "aprobado",
        budget_approved_at: oca.budget_approved_at || new Date(),
        budget_approved_by: oca.budget_approved_by || req.user.id,
        budget_approved_by_supervisor_id: approved_by_supervisor_id || oca.budget_approved_by_supervisor_id,
      });
      return res.status(200).json({ data: oca });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  getClientRate: async (req, res) => {
    if (!userHasPermission(req.user, "budget_prices_read")) {
      return res.status(403).json({ error: "No tiene permiso para ver el valor de referencia de la OCA." });
    }
    try {
      const { clientId } = req.params;
      const ocaType = req.query.oca_type || "man_hours";
      const vehicleId = req.query.vehicle_id || null;
      const rate = await db.OcaClientRate.findOne({ where: { client_id: clientId, oca_type: ocaType, vehicle_id: vehicleId } });
      return res.status(200).json({ data: rate });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  getClientRateHistory: async (req, res) => {
    if (!userHasPermission(req.user, "budget_prices_read")) {
      return res.status(403).json({ error: "No tiene permiso para ver el historial del valor de referencia de la OCA." });
    }
    try {
      const { clientId } = req.params;
      const ocaType = req.query.oca_type || "man_hours";
      const vehicleId = req.query.vehicle_id || null;
      const history = await db.OcaClientRateHistory.findAll({
        where: { client_id: clientId, oca_type: ocaType, vehicle_id: vehicleId },
        include: [{ model: db.User, as: "changedBy", attributes: ["id", "name", "lastname"] }],
        order: [["created_at", "DESC"]],
      });
      return res.status(200).json({ data: history });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};
