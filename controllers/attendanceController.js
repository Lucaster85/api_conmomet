const { sendServerError } = require("../helpers/httpErrors");
const db = require("../models");
const { uploadToR2, deleteFromR2 } = require("../helpers");
const { findLockedDate } = require("../services/attendancePeriodGuard");
const { checkNewAbsence, findDayConflict, parseHours, LOCKED_PERIOD_ERROR } = require("../services/attendanceService");

// Presentismo carga solo faltas; vacaciones y licencias salen de Licencias (FLOWS.md §105).
const ABSENCE_STATUSES = ["absent", "justified"];
const ONLY_ABSENCES_ERROR = "En Presentismo solo se cargan faltas. Las licencias y vacaciones se cargan desde Licencias y vacaciones.";
const FROM_LEAVE_ERROR = "Este registro viene de una solicitud de Licencias y vacaciones: se corrige desde ahí.";

// Los registros generados por una solicitud la referencian en la nota (ver leaveRequestController).
const isFromLeaveRequest = (attendance) => /— Solicitud #\d+/.test(attendance.notes || "");

module.exports = {
  getAll: async (req, res) => {
    try {
      const { employee_id, date_from, date_to, status } = req.query;
      const where = {};

      if (employee_id) where.employee_id = employee_id;
      if (status) where.status = status;
      if (date_from || date_to) {
        const { Op } = require("sequelize");
        where.date = {};
        if (date_from) where.date[Op.gte] = date_from;
        if (date_to) where.date[Op.lte] = date_to;
      }

      const { count, rows } = await db.Attendance.findAndCountAll({
        where,
        include: [{ model: db.Employee, as: "employee", attributes: ["id", "name", "lastname"] }],
        order: [["date", "DESC"]],
      });
      const data = rows.map((row) => ({ ...row.toJSON(), from_leave_request: isFromLeaveRequest(row) }));
      return res.status(200).json({ count, data });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  create: async (req, res) => {
    const { employee_id, date, status, notes, hours } = req.body;
    const file = req.file;

    if (!employee_id || !date || !status) {
      return res.status(400).json({ error: "Empleado, fecha y estado son obligatorios." });
    }

    if (!ABSENCE_STATUSES.includes(status)) {
      return res.status(400).json({ error: ONLY_ABSENCES_ERROR });
    }

    try {
      const employee = await db.Employee.findByPk(employee_id);
      if (!employee) return res.status(404).json({ error: "Empleado no encontrado." });

      const parsed = await checkNewAbsence(employee, date, hours);
      if (parsed.error) return res.status(400).json({ error: parsed.error });

      let document_url = null;
      let document_key = null;
      let document_name = null;

      if (file) {
        const folder = `employees/${employee_id}/attendance`;
        document_url = await uploadToR2(file, folder);
        document_key = document_url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, "");
        document_name = file.originalname;
      }

      const attendance = await db.Attendance.create({
        employee_id, date, status, notes, hours: parsed.hours, document_url, document_key, document_name,
      });

      return res.status(201).json({ data: attendance });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  update: async (req, res) => {
    try {
      const attendance = await db.Attendance.findByPk(req.params.id);
      if (!attendance) return res.status(404).json({ error: "Registro no encontrado." });

      const { status, notes, hours } = req.body;
      const file = req.file;

      if (isFromLeaveRequest(attendance)) return res.status(400).json({ error: FROM_LEAVE_ERROR });
      if (!ABSENCE_STATUSES.includes(attendance.status) || (status && !ABSENCE_STATUSES.includes(status))) {
        return res.status(400).json({ error: ONLY_ABSENCES_ERROR });
      }

      const employee = await db.Employee.findByPk(attendance.employee_id, { paranoid: false });
      const parsed = parseHours(hours, employee);
      if (parsed.error) return res.status(400).json({ error: parsed.error });

      if (await findLockedDate(employee, [attendance.date])) {
        return res.status(400).json({ error: LOCKED_PERIOD_ERROR });
      }

      // Solo si cambia el tiempo: corregir el tipo o las notas no altera lo que suma el día.
      const currentHours = attendance.hours == null ? null : Number(attendance.hours);
      if (parsed.hours !== currentHours) {
        const conflict = await findDayConflict(employee, attendance.date, parsed.hours, { excludeId: attendance.id });
        if (conflict) return res.status(400).json({ error: conflict });
      }

      let document_url = attendance.document_url;
      let document_key = attendance.document_key;
      let document_name = attendance.document_name;

      if (file) {
        // Delete old document if exists
        if (attendance.document_url) {
          await deleteFromR2(attendance.document_url);
        }
        const folder = `employees/${attendance.employee_id}/attendance`;
        document_url = await uploadToR2(file, folder);
        document_key = document_url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, "");
        document_name = file.originalname;
      }

      await attendance.update({ status, notes, hours: parsed.hours, document_url, document_key, document_name });

      return res.status(200).json({ data: attendance });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  destroy: async (req, res) => {
    try {
      const attendance = await db.Attendance.findByPk(req.params.id);
      if (!attendance) return res.status(404).json({ error: "Registro no encontrado." });

      // Las vacaciones y licencias cargadas directo acá (antes de §105) sí se pueden eliminar:
      // no tienen solicitud desde donde corregirlas.
      if (isFromLeaveRequest(attendance)) return res.status(400).json({ error: FROM_LEAVE_ERROR });

      const employee = await db.Employee.findByPk(attendance.employee_id, { paranoid: false });
      if (await findLockedDate(employee, [attendance.date])) {
        return res.status(400).json({ error: LOCKED_PERIOD_ERROR });
      }

      await attendance.destroy();
      if (attendance.document_url) await deleteFromR2(attendance.document_url);

      return res.status(200).json({ data: { id: attendance.id } });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};
