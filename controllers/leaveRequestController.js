const { sendServerError } = require("../helpers/httpErrors");
const db = require("../models");
const { Op } = require("sequelize");
const { uploadToR2, deleteFromR2 } = require("../helpers");

const { getVacationBalance } = require("../services/vacationBalanceService");
const { findLockedDate } = require("../services/attendancePeriodGuard");

// Las faltas (justificadas o no) se cargan en Presentismo. "other" es la Licencia especial
// (matrimonio, nacimiento, fallecimiento, examen), que es paga: genera una falta justificada.
const LEAVE_TYPES = ["vacation", "medical_leave", "other"];

const eachDate = (start, end) => {
  const dates = [];
  const current = new Date(`${start}T12:00:00Z`);
  let date = start;
  while (date <= end) {
    dates.push(date);
    current.setUTCDate(current.getUTCDate() + 1);
    date = current.toISOString().split("T")[0];
  }
  return dates;
};

// Devuelve el mensaje de error si algún día de la solicitud cae en una quincena cerrada o pagada.
async function lockedPeriodError(leaveRequest, transaction) {
  const employee = await db.Employee.findByPk(leaveRequest.employee_id, { paranoid: false, transaction });
  const locked = await findLockedDate(employee, eachDate(leaveRequest.start_date, leaveRequest.end_date), { transaction });
  if (!locked) return null;
  const [year, month, day] = locked.split("-");
  return `El ${day}/${month}/${year} cae en una quincena que ya está cerrada o pagada.`;
}

const mapLeaveTypeToAttendanceStatus = (leaveType) => {
  switch (leaveType) {
    case 'vacation': return 'vacation';
    case 'medical_leave': return 'medical_leave';
    default: return 'justified';
  }
};

module.exports = {
  getAll: async (req, res) => {
    try {
      const { employee_id, leave_type, status, year, include_closed } = req.query;
      const where = {};

      if (employee_id) where.employee_id = employee_id;
      if (leave_type) where.leave_type = leave_type;
      if (status) where.status = status;
      else if (include_closed !== "true") where.status = { [Op.notIn]: ["rejected", "cancelled"] };


      if (year) {
        where.start_date = {
          [Op.gte]: `${year}-01-01`,
          [Op.lte]: `${year}-12-31`,
        };
      }

      const { count, rows } = await db.LeaveRequest.findAndCountAll({
        where,
        include: [
          { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname", "dni"] },
          { model: db.User, as: "requester", attributes: ["id", "name", "lastname"] },
          { model: db.User, as: "approver", attributes: ["id", "name", "lastname"] },
        ],
        order: [["start_date", "DESC"]],
      });
      return res.status(200).json({ count, data: rows });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  getBalance: async (req, res) => {
    try {
      const employeeId = req.params.employeeId;
      const employee = await db.Employee.findByPk(employeeId);
      if (!employee) return res.status(404).json({ error: "Empleado no encontrado" });

      const data = await getVacationBalance(employee);
      return res.status(200).json({ data });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  create: async (req, res) => {
    try {
      const { employee_id, leave_type, start_date, end_date, notes } = req.body;
      const file = req.file;

      if (!employee_id || !leave_type || !start_date || !end_date) {
        return res.status(400).json({ error: "Faltan campos obligatorios" });
      }

      if (!LEAVE_TYPES.includes(leave_type)) {
        return res.status(400).json({ error: "Tipo de licencia inválido. Las faltas se cargan en Presentismo." });
      }

      const start = new Date(start_date);
      const end = new Date(end_date);
      if (end < start) {
        return res.status(400).json({ error: "La fecha de fin no puede ser menor a la fecha de inicio" });
      }

      // Calculate total days (inclusive)
      const total_days = Math.round(Math.abs(end - start) / (1000 * 60 * 60 * 24)) + 1;

      // File upload
      let document_url = null;
      let document_key = null;
      let document_name = null;

      if (file) {
        const folder = `employees/${employee_id}/leave-requests`;
        document_url = await uploadToR2(file, folder);
        document_key = document_url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, "");
        document_name = file.originalname;
      }

      const leaveRequest = await db.LeaveRequest.create({
        employee_id,
        leave_type,
        start_date,
        end_date,
        total_days,
        notes,
        status: 'pending',
        document_url,
        document_key,
        document_name,
        requested_by: req.user ? req.user.id : null,
      });

      return res.status(201).json({ data: leaveRequest });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  approve: async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
      const leaveRequest = await db.LeaveRequest.findByPk(req.params.id);
      if (!leaveRequest) {
        await t.rollback();
        return res.status(404).json({ error: "Solicitud no encontrada" });
      }

      if (leaveRequest.status !== 'pending') {
        await t.rollback();
        return res.status(400).json({ error: `No se puede aprobar una solicitud en estado: ${leaveRequest.status}` });
      }

      const lockedError = await lockedPeriodError(leaveRequest, t);
      if (lockedError) {
        await t.rollback();
        return res.status(400).json({ error: lockedError });
      }

      await leaveRequest.update({
        status: 'approved',
        approved_by: req.user ? req.user.id : null,
        approved_at: new Date(),
      }, { transaction: t });

      // Generate Attendance records
      for (const date of eachDate(leaveRequest.start_date, leaveRequest.end_date)) {
        const status = mapLeaveTypeToAttendanceStatus(leaveRequest.leave_type);
        const [existing, ...others] = await db.Attendance.findAll({
          where: { employee_id: leaveRequest.employee_id, date },
          transaction: t,
        });

        if (!existing) {
          await db.Attendance.create({
            employee_id: leaveRequest.employee_id,
            date,
            status,
            notes: `Generado automáticamente — Solicitud #${leaveRequest.id}`,
            document_url: leaveRequest.document_url,
            document_key: leaveRequest.document_key,
            document_name: leaveRequest.document_name,
          }, { transaction: t });
        } else {
          // La licencia pisa lo que hubiera ese día, incluidas las faltas parciales.
          for (const other of others) await other.destroy({ transaction: t });
          await existing.update({
            status,
            hours: null,
            notes: `Sobrescrito automáticamente — Solicitud #${leaveRequest.id}`,
          }, { transaction: t });
        }
      }

      await t.commit();
      return res.status(200).json({ data: leaveRequest });
    } catch (error) {
      await t.rollback();
      return sendServerError(res, error);
    }
  },

  reject: async (req, res) => {
    try {
      const leaveRequest = await db.LeaveRequest.findByPk(req.params.id);
      if (!leaveRequest) return res.status(404).json({ error: "Solicitud no encontrada" });

      if (leaveRequest.status !== 'pending') {
        return res.status(400).json({ error: `No se puede rechazar una solicitud en estado: ${leaveRequest.status}` });
      }

      await leaveRequest.update({
        status: 'rejected',
        notes: req.body.notes ? `${leaveRequest.notes || ''}\nRechazo: ${req.body.notes}` : leaveRequest.notes,
      });

      return res.status(200).json({ data: leaveRequest });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  cancel: async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
      const leaveRequest = await db.LeaveRequest.findByPk(req.params.id);
      if (!leaveRequest) {
        await t.rollback();
        return res.status(404).json({ error: "Solicitud no encontrada" });
      }

      if (leaveRequest.status === 'cancelled') {
        await t.rollback();
        return res.status(400).json({ error: "La solicitud ya está cancelada" });
      }

      const previousStatus = leaveRequest.status;

      // Solo una aprobada tiene registros en Presentismo que la cancelación borraría.
      if (previousStatus === 'approved') {
        const lockedError = await lockedPeriodError(leaveRequest, t);
        if (lockedError) {
          await t.rollback();
          return res.status(400).json({ error: lockedError });
        }
      }

      await leaveRequest.update({
        status: 'cancelled',
      }, { transaction: t });

      // If it was approved, we need to delete the attendance records
      if (previousStatus === 'approved') {
        await db.Attendance.destroy({
          where: {
            employee_id: leaveRequest.employee_id,
            date: {
              [Op.between]: [leaveRequest.start_date, leaveRequest.end_date],
            },
            notes: {
              [Op.like]: `%Solicitud #${leaveRequest.id}%`
            }
          },
          transaction: t,
        });
      }

      await t.commit();
      return res.status(200).json({ data: leaveRequest });
    } catch (error) {
      await t.rollback();
      return sendServerError(res, error);
    }
  },
};
