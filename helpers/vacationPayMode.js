"use strict";
// Cómo se liquidan las vacaciones de mensualizados y quincenales fijos (FIXED_SALARY_VACATION_MODE).
// Es una decisión de cada instalación, no se muestra ni se configura en el sistema. No afecta a los
// jornalizados ni a las vacaciones no gozadas de la liquidación final.
const VACATION_PAY_MODES = Object.freeze({
  // LCT art. 155a: días corridos a sueldo/25, descontando los hábiles del sueldo base.
  LEGAL: "legal",
  // Cobran el mismo sueldo de siempre: la línea "Vacaciones" paga los mismos días hábiles que se descuentan.
  SAME_SALARY: "same_salary",
});

const warned = new Set();

/** Se lee en cada llamada (no al cargar el módulo) para que los tests puedan alternar la variable. */
function getFixedSalaryVacationMode() {
  const value = (process.env.FIXED_SALARY_VACATION_MODE || "").trim();
  if (!value) return VACATION_PAY_MODES.LEGAL;
  if (Object.values(VACATION_PAY_MODES).includes(value)) return value;
  if (!warned.has(value)) {
    warned.add(value);
    console.warn(`[liquidación] FIXED_SALARY_VACATION_MODE="${value}" no es válido: se usa "${VACATION_PAY_MODES.LEGAL}".`);
  }
  return VACATION_PAY_MODES.LEGAL;
}

module.exports = { VACATION_PAY_MODES, getFixedSalaryVacationMode };
