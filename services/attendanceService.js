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

const isPartialAbsence = (record) =>
  (record.status === "absent" || record.status === "justified") && record.hours != null;

const formatDay = (date) => date.split("-").reverse().join("/");

const formatDuration = (hours) => {
  const minutes = Math.round(hours * 60);
  return [Math.floor(minutes / 60) && `${Math.floor(minutes / 60)} h`, minutes % 60 && `${minutes % 60} min`]
    .filter(Boolean)
    .join(" ");
};

/**
 * Qué más admite un día que ya tiene registros: solo parciales junto a otros parciales, sumando
 * hasta 8 horas. Un día completo, unas vacaciones o una licencia no admiten nada más.
 * Devuelve el mensaje de error, o null si `hours` (null = día completo) entra en el día.
 */
async function findDayConflict(employee, date, hours, { excludeId, allowPartials = true } = {}) {
  const records = (await db.Attendance.findAll({ where: { employee_id: employee.id, date } }))
    .filter((r) => r.id !== excludeId);
  if (records.length === 0) return null;

  const who = `${employee.name} ${employee.lastname}`;
  const day = formatDay(date);
  const blocking = records.find((r) => !isPartialAbsence(r));
  if (blocking) return `${who} ya tiene ${EXISTING_LABELS[blocking.status]} el ${day}.`;

  const loaded = records.reduce((sum, r) => sum + Number(r.hours), 0);
  if (!allowPartials) return `${who} ya tiene ${formatDuration(loaded)} de faltas el ${day}.`;
  if (hours === null) return `${who} ya tiene faltas parciales el ${day}: no se puede cargar además el día completo.`;
  if (loaded + hours > HOURS_PER_DAY) {
    return `${who} ya tiene ${formatDuration(loaded)} de faltas el ${day}: sumando estas se pasan las 8 horas.`;
  }
  return null;
}

/**
 * Valida el alta de una falta: horas, quincena abierta y que entre en el día.
 * Devuelve { error } o { hours } con las horas a guardar.
 */
async function checkNewAbsence(employee, date, hours, { allowPartials = true } = {}) {
  const parsed = parseHours(hours, employee);
  if (parsed.error) return parsed;

  if (await findLockedDate(employee, [date])) return { error: LOCKED_PERIOD_ERROR };

  const conflict = await findDayConflict(employee, date, parsed.hours, { allowPartials });
  if (conflict) return { duplicate: true, error: conflict };

  return parsed;
}

module.exports = { checkNewAbsence, findDayConflict, parseHours, hasHours, LOCKED_PERIOD_ERROR };
