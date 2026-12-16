"use strict";
// Validaciones del alta de una falta, compartidas por Presentismo (attendanceController) y por la
// llegada tarde que se marca en Carga de horas (timeEntryController). FLOWS.md §105 y §106.
const db = require("../models");
const { findLockedDate } = require("./attendancePeriodGuard");

const HOURS_PER_DAY = 8;
// Los parciales van de a 15 minutos, para que el descuento sea fácil de controlar.
const FRACTIONS_PER_HOUR = 4;

const LOCKED_PERIOD_ERROR = "No se pueden cargar ni modificar faltas en una quincena que ya está cerrada o pagada.";

const EXISTING_LABELS = {
  absent: "una falta injustificada cargada",
  justified: "una falta justificada cargada",
  vacation: "vacaciones cargadas",
  medical_leave: "una licencia médica cargada",
};

const hasHours = (hours) => hours !== undefined && hours !== null && hours !== "";

// Devuelve { error } o { hours }. Un parcial de la jornada entera se guarda como día completo (null).
function parseHours(hours, employee) {
  if (!hasHours(hours)) return { hours: null };
  const value = Number(hours);
  if (!(value > 0 && value <= HOURS_PER_DAY)) return { error: "Las horas parciales deben estar entre 0 y 8." };
  if (!Number.isInteger(value * FRACTIONS_PER_HOUR)) {
    return { error: "Las horas parciales se cargan en fracciones de 15 minutos." };
  }
  if (employee.pay_type === "hourly") {
    return { error: "Las horas parciales solo aplican a mensualizados y quincenales." };
  }
  return { hours: value >= HOURS_PER_DAY ? null : value };
}

/**
 * Valida el alta de una falta: horas, quincena abierta y un solo registro por empleado y día.
 * Devuelve { error } o { hours } con las horas a guardar.
 */
async function checkNewAbsence(employee, date, hours) {
  const parsed = parseHours(hours, employee);
  if (parsed.error) return parsed;

  if (await findLockedDate(employee, [date])) return { error: LOCKED_PERIOD_ERROR };

  const existing = await db.Attendance.findOne({ where: { employee_id: employee.id, date } });
  if (existing) {
    const [year, month, day] = date.split("-");
    return {
      duplicate: true,
      error: `${employee.name} ${employee.lastname} ya tiene ${EXISTING_LABELS[existing.status]} el ${day}/${month}/${year}.`,
    };
  }

  return parsed;
}

module.exports = { checkNewAbsence, parseHours, hasHours, LOCKED_PERIOD_ERROR };
