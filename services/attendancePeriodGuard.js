"use strict";
// Guarda de quincena cerrada/pagada para Presentismo y Licencias (FLOWS.md §105).
const { Op } = require("sequelize");
const db = require("../models");
const { NON_QUINCENA_TYPES } = require("../helpers/payPeriodTypes");

/**
 * Devuelve la primera de `dates` (YYYY-MM-DD) cuya liquidación ya está cerrada o pagada, o null.
 *
 * Qué quincena "liquida" una fecha depende de la modalidad:
 * - Mensualizado: la 2ª quincena de ese mes, que es la que liquida el mes entero. Una falta del
 *   día 5 se puede cargar aunque la 1Q esté cerrada, mientras la 2Q siga abierta.
 * - Quincenal y jornalizado: la quincena que contiene la fecha.
 *
 * Una quincena que todavía no existe no bloquea.
 */
async function findLockedDate(employee, dates, { transaction } = {}) {
  const lockedPeriods = await db.PayPeriod.findAll({
    where: {
      status: { [Op.in]: ["closed", "paid"] },
      // El aguinaldo y la liquidación final abarcan más que una quincena: no bloquean.
      type: { [Op.notIn]: NON_QUINCENA_TYPES },
    },
    attributes: ["type", "month", "year", "start_date", "end_date"],
    transaction,
  });

  const isLocked = (date) => {
    if (employee.pay_type === "monthly") {
      const [year, month] = date.split("-").map(Number);
      return lockedPeriods.some((p) => p.type === "second_half" && p.year === year && p.month === month);
    }
    return lockedPeriods.some((p) => p.start_date <= date && date <= p.end_date);
  };

  return dates.find(isLocked) || null;
}

module.exports = { findLockedDate };
