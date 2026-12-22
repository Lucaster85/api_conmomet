const { sendServerError } = require("../helpers/httpErrors");
const { Op } = require("sequelize");
const db = require("../models");
const { recordAudit } = require("../services/auditLogService");
const { computeNetAmount, sumAdjustments, calculateMonthlyOvertimeAmount } = require("../helpers/payrollCalculations");
const { prorateFixedSalary } = require("../helpers/terminationCalculations");
const { uploadToR2 } = require("../helpers");
const { deductibleAdvanceWhere } = require("../helpers/salaryAdvanceScope");
const { findDueLoanInstallments } = require("../services/loanInstallmentDue");
const { installmentDeductionAmount, buildPaymentNotes, refreshLoanStatus } = require("../services/loanCarryover");
const { resolvePeriodUsdRate } = require("../services/periodUsdRate");
const { semesterOfMonth, sacLabel } = require("../helpers/sacCalculations");
const { NON_QUINCENA_TYPES } = require("../helpers/payPeriodTypes");
const { VACATION_PAY_MODES, getFixedSalaryVacationMode } = require("../helpers/vacationPayMode");
const { INDEMNITY_LINE_TYPES, FinalPayrollError, findTerminationOfEntry, confirmFinalEntry, onFinalEntryPaid, computePendingDebt } = require("../services/finalPayrollService");
const { sacPaymentBlockedReason, loadSemesterEntries, hasSemesterEntry, computeEmployeeSac, buildSacAdjustmentLines } = require("../services/sacService");
const { findCurrentTerminationsFor } = require("../services/terminationGuards");
const { discardDraftEntry, PayrollEntryDiscardError } = require("../services/payrollEntryDiscard");

/**
 * Rounds to 2 decimal places.
 */
const r2 = (n) => Math.round(n * 100) / 100;

/**
 * Sueldo fijo que corresponde al período según la fecha de ingreso: entero si ya era empleado al
 * inicio, y `sueldo mensual / 30 × días` desde el ingreso si entró a mitad de período (mismo
 * criterio que los haberes de un egreso). El mensualizado se liquida en la 2ª quincena pero cobra
 * el mes completo, así que su período arranca el día 1.
 * @returns {{ salary: number, days: number|null }} `days` = null cuando no hay prorrateo
 */
function fixedSalaryForPeriod(emp, period, salary, equivalentMonthlySalary) {
  const start = emp.pay_type === "monthly" ? `${period.end_date.slice(0, 8)}01` : period.start_date;
  if (!emp.hire_date || emp.hire_date <= start) return { salary, days: null };
  const prorated = prorateFixedSalary(equivalentMonthlySalary, emp.hire_date, period.end_date);
  // En un mes de 31 días, ingresar el 2 da 30 días: es el sueldo entero.
  if (prorated.amount >= salary) return { salary, days: null };
  return { salary: prorated.amount, days: prorated.days };
}

/**
 * NEW ENGINE: Generate PayrollLines for an employee with EmployeeRates configured.
 * Returns { lines, gross_amount, totalRegularHours, totalOt50, totalOt100, lateCount }.
 */
async function generateFlexibleLines(emp, period, timeEntries, holidays, vacationAttendances = [], medicalLeaveAttendances = [], justifiedAttendances = [], absentAttendances = [], conceptsById = new Map()) {
  const isMonthly = emp.pay_type === "monthly";
  const isBiweeklyFixed = emp.pay_type === "biweekly_fixed";
  const isFixedSalary = isMonthly || isBiweeklyFixed;
  const lines = [];

  // Load employee rates with concept info
  const empRates = await db.EmployeeRate.findAll({
    where: { employee_id: emp.id },
    include: [{ model: db.PayrollConcept, as: "concept", attributes: ["id", "name", "code", "calc_type"] }],
  });

  // Build a set of holiday dates for quick lookup
  const holidayDates = new Set(holidays.map(h => h.date));

  let totalRegularHours = 0;
  let totalOt50 = 0;
  let totalOt100 = 0;
  let lateCount = 0;

  if (isFixedSalary) {
    // ===== MENSUALIZADO / QUINCENAL FIJO =====
    // Find the "base" rate (concept_id = null) for salary + snr
    const baseRate = empRates.find(r => !r.concept_id);
    const monthlySalary = parseFloat(emp.monthly_salary || 0); // sueldo real de la tarifa: mensual si isMonthly, quincenal fijo si isBiweeklyFixed
    const divisor = parseFloat(process.env.OVERTIME_DIVISOR || 200);
    // Para quincenal fijo, las TASAS (hora base, hora extra, día de vacaciones) se derivan de un
    // "sueldo mensual equivalente" (quincenal x2), para que den exactamente igual que si el
    // empleado siguiera mensualizado. El monto que efectivamente se paga como "Sueldo base"
    // sigue siendo el `monthlySalary` real (sin duplicar) — ver más abajo.
    const equivalentMonthlySalary = isBiweeklyFixed ? monthlySalary * 2 : monthlySalary;
    const baseHourRate = r2(equivalentMonthlySalary / divisor); // valor hora derivado del sueldo, mismo divisor que las extras (sin el x2.0)
    const HOURS_PER_DAY = 8;

    // Vacaciones: los días hábiles ya están cubiertos por el sueldo fijo, así que se descuentan del "Sueldo base"
    // y se pagan en una línea aparte. Cuántos días paga esa línea depende de FIXED_SALARY_VACATION_MODE:
    // "legal" (LCT art. 155a) paga los días corridos; "same_salary" solo los hábiles, y el total da el sueldo de siempre.
    const vacationDailyRate = r2(equivalentMonthlySalary / 25);
    const vacationCalendarDays = vacationAttendances.length;
    const vacationWorkingDays = vacationAttendances.filter(att => {
      const dow = new Date(att.date + 'T12:00:00').getDay();
      return dow >= 1 && dow <= 5;
    }).length;
    const vacationDeductionAmount = monthlySalary > 0 ? r2(vacationWorkingDays * vacationDailyRate) : 0;

    // Medical leave: horas a descontar del "Sueldo base" (se pagan aparte, a la hora de gremio, más abajo)
    const guildRate = emp.category ? parseFloat(emp.category.guild_hourly_rate || 0) : 0;
    let totalMedicalLeaveHours = 0;
    if (guildRate > 0 && monthlySalary > 0) {
      for (const att of medicalLeaveAttendances) {
        const dayOfWeek = new Date(att.date + 'T12:00:00').getDay();
        if (dayOfWeek === 0 || dayOfWeek === 6) continue; // fines de semana no se descuentan (no se trabajan)
        if (holidayDates.has(att.date)) continue; // feriados van por su propio circuito
        const dayHours = att.hours != null ? parseFloat(att.hours) : HOURS_PER_DAY; // soporta licencia parcial
        totalMedicalLeaveHours += dayHours;
      }
    }
    const medicalLeaveDeductionAmount = r2(totalMedicalLeaveHours * baseHourRate);

    // Sueldo base: los mensualizados cobran una sola vez al mes (second_half); los quincenales
    // fijos cobran en AMBAS quincenas, cada una con el sueldo fijo de su tarifa. Ya neteado
    // de los días de vacaciones y las horas de licencia médica que se pagan como líneas aparte.
    // Quien ingresó a mitad del período cobra solo los días desde su ingreso.
    const { salary: periodSalary, days: hiredDays } = fixedSalaryForPeriod(emp, period, monthlySalary, equivalentMonthlySalary);
    if ((isBiweeklyFixed || period.type === "second_half") && periodSalary > 0) {
      const netSalary = r2(periodSalary - vacationDeductionAmount - medicalLeaveDeductionAmount);
      lines.push({
        concept_id: null,
        label: hiredDays === null ? "Sueldo base" : `Sueldo base (${hiredDays} ${hiredDays === 1 ? "día" : "días"} desde el ingreso)`,
        quantity: 1,
        rate: netSalary,
        subtotal: netSalary,
        line_type: "fixed",
      });
    }

    // Fórmula compartida con mensualizados y quincenales fijos (ver helpers/payrollCalculations.js)
    // — no duplicar el cálculo acá. Se le pasa el sueldo equivalente mensual para que la tasa de
    // extras de un quincenal fijo dé igual que la de un mensualizado con el mismo sueldo real.
    const otResult = calculateMonthlyOvertimeAmount(equivalentMonthlySalary, baseRate ? baseRate.extras_rate : 0, timeEntries);
    if (otResult.extrasRate100 > 0) {
      if (otResult.ot50Hours > 0) {
        totalOt50 = otResult.ot50Hours;
        lines.push({
          concept_id: null,
          label: "Extras 50%",
          quantity: otResult.ot50Hours,
          rate: otResult.extrasRate50,
          subtotal: r2(otResult.ot50Hours * otResult.extrasRate50),
          line_type: "extras_50",
        });
      }

      if (otResult.ot100Hours > 0) {
        totalOt100 = otResult.ot100Hours;
        lines.push({
          concept_id: null,
          label: "Extras 100%",
          quantity: otResult.ot100Hours,
          rate: otResult.extrasRate100,
          subtotal: r2(otResult.ot100Hours * otResult.extrasRate100),
          line_type: "extras_100",
        });
      }
    }

    // Línea de vacaciones a sueldo/25: días corridos en "legal", días hábiles en "same_salary" (compensa exacto
    // lo descontado). El descuento va directo en el "Sueldo base" de arriba, para no mostrarle al operario un
    // pago y un descuento por lo mismo. Con "same_salary" y vacaciones solo en fin de semana no hay línea.
    const vacationPaidDays = getFixedSalaryVacationMode() === VACATION_PAY_MODES.SAME_SALARY
      ? vacationWorkingDays
      : vacationCalendarDays;
    if (vacationPaidDays > 0 && monthlySalary > 0 && (isBiweeklyFixed || period.type === "second_half")) {
      lines.push({
        concept_id: null,
        label: 'Vacaciones',
        quantity: vacationPaidDays,
        rate: vacationDailyRate,
        subtotal: r2(vacationPaidDays * vacationDailyRate),
        line_type: 'vacation',
      });
    }

    // Medical leave: se paga a la hora de gremio (Categoría/CCT). Las horas ya se descontaron
    // directo del "Sueldo base" arriba, por la misma razón que en vacaciones.
    if (totalMedicalLeaveHours > 0 && (isBiweeklyFixed || period.type === "second_half")) {
      lines.push({
        concept_id: null,
        label: "Licencia Médica",
        quantity: r2(totalMedicalLeaveHours),
        rate: guildRate,
        subtotal: r2(totalMedicalLeaveHours * guildRate),
        line_type: "medical_leave",
      });
    }

    // Unjustified absences for monthly employees: deduct hours (full day or partial) at extras-derived rate
    if (absentAttendances.length > 0 && monthlySalary > 0) {
      let totalAbsentHours = 0;
      for (const att of absentAttendances) {
        const dayOfWeek = new Date(att.date + 'T12:00:00').getDay();
        if (dayOfWeek === 0 || dayOfWeek === 6) continue;
        if (holidayDates.has(att.date)) continue;
        totalAbsentHours += att.hours != null ? parseFloat(att.hours) : HOURS_PER_DAY;
      }

      if (totalAbsentHours > 0 && (isBiweeklyFixed || period.type === "second_half")) {
        lines.push({
          concept_id: null,
          label: "Descuento falta injustificada",
          quantity: r2(totalAbsentHours),
          rate: baseHourRate,
          subtotal: r2(totalAbsentHours * baseHourRate * -1),
          line_type: "absence_deduction",
        });
      }
    }

    lateCount = timeEntries.filter(te => te.is_late).length;

  } else {
    // ===== JORNALIZADO =====

    // Group time entries by concept_id
    const entriesByConcept = {};
    for (const te of timeEntries) {
      const cid = te.concept_id || "_default";
      if (!entriesByConcept[cid]) entriesByConcept[cid] = [];
      entriesByConcept[cid].push(te);
    }

    // Process each concept group
    for (const [conceptKey, conceptEntries] of Object.entries(entriesByConcept)) {
      const conceptId = conceptKey === "_default" ? null : parseInt(conceptKey);

      // Find the matching rate
      let rate, guildRate, conceptName;

      if (conceptId) {
        // Specific concept: find matching EmployeeRate
        const empRate = empRates.find(r => r.concept_id === conceptId);
        if (empRate) {
          rate = parseFloat(empRate.rate);
          guildRate = parseFloat(empRate.guild_rate || 0);
          conceptName = empRate.concept?.name || "Hs trabajadas";
        } else {
          // Sin tarifa específica configurada para este concepto: se paga a la tarifa
          // general del empleado (mismo criterio que la rama sin concepto). El aviso
          // visual de esto se calcula en getByPeriod comparando EmployeeRates existentes.
          rate = parseFloat(emp.hourly_rate || 0);
          guildRate = emp.category ? parseFloat(emp.category.guild_hourly_rate || 0) : 0;
          conceptName = conceptsById.get(conceptId)?.name || "Hs trabajadas";
          if (rate <= 0) continue;
        }
      } else {
        // No concept: use employee's base hourly_rate (particular rate)
        rate = parseFloat(emp.hourly_rate || 0);
        // If employee has a categoria, use its guild_hourly_rate for holiday/non-worked-holiday calcs
        guildRate = emp.category ? parseFloat(emp.category.guild_hourly_rate || 0) : 0;
        conceptName = "Hs Regulares";
        if (rate <= 0) continue;
      }

      // Separate entries by holiday / non-holiday
      let regularHours = 0;
      let holidayHours = 0;
      let ot50Hours = 0;
      let ot100Hours = 0;

      for (const te of conceptEntries) {
        const isHoliday = holidayDates.has(te.date);
        const regH = parseFloat(te.regular_hours || 0);
        const ot50 = parseFloat(te.overtime_50_hours || 0);
        const ot100 = parseFloat(te.overtime_100_hours || 0);

        // Siempre sumamos las horas regulares trabajadas
        regularHours += regH;

        if (isHoliday) {
          // Además, las horas trabajadas en feriado se pagan como "Feriado" (suele ser al 100%)
          holidayHours += regH;
          // Las extras en feriado van al 100%
          ot100Hours += ot50 + ot100;
        } else {
          ot50Hours += ot50;
          ot100Hours += ot100;
        }

        if (te.is_late) lateCount++;
      }

      totalRegularHours += regularHours + holidayHours;
      totalOt50 += ot50Hours;
      totalOt100 += ot100Hours;

      // Line: regular hours
      if (regularHours > 0) {
        lines.push({
          concept_id: conceptId,
          label: conceptName,
          quantity: r2(regularHours),
          rate: rate,
          subtotal: r2(regularHours * rate),
          line_type: "regular",
        });
      }

      // Line: extras 50%
      if (ot50Hours > 0) {
        const extrasRate50 = r2(rate * 0.5);
        lines.push({
          concept_id: conceptId,
          label: `Recargo 50% ${conceptName}`,
          quantity: r2(ot50Hours),
          rate: extrasRate50,
          subtotal: r2(ot50Hours * extrasRate50),
          line_type: "extras_50",
        });
      }

      // Line: extras 100%
      if (ot100Hours > 0) {
        const extrasRate100 = r2(rate * 1.0);
        lines.push({
          concept_id: conceptId,
          label: `Recargo 100% ${conceptName}`,
          quantity: r2(ot100Hours),
          rate: extrasRate100,
          subtotal: r2(ot100Hours * extrasRate100),
          line_type: "extras_100",
        });
      }

      // Line: holiday hours (worked)
      if (holidayHours > 0) {
        const holidayRate = rate;  // Feriado trabajado → tarifa general (no CCT)
        const holidayLabel = conceptId ? `Feriado T ${conceptName}` : "Feriado T";
        lines.push({
          concept_id: conceptId,
          label: holidayLabel,
          quantity: r2(holidayHours),
          rate: holidayRate,
          subtotal: r2(holidayHours * holidayRate),
          line_type: "holiday",
        });
      }
    }

    // Vacation days (LCT Art. 155b): tarifa_diaria (hourly × 8hs) × días corridos en el período
    // Priority: category guild_hourly_rate > employee hourly_rate (arreglo particular)
    if (vacationAttendances.length > 0) {
      const categoriaRate = emp.category ? parseFloat(emp.category.guild_hourly_rate || 0) : 0;
      const particularRate = parseFloat(emp.hourly_rate || 0);
      const vacationHourlyRate = categoriaRate > 0 ? categoriaRate : particularRate;

      if (vacationHourlyRate > 0) {
        const dailyRate = r2(vacationHourlyRate * 8);
        const vacationDays = vacationAttendances.length;
        lines.push({
          concept_id: null,
          label: "Vacaciones",
          quantity: vacationDays,
          rate: dailyRate,
          subtotal: r2(vacationDays * dailyRate),
          line_type: "vacation",
        });
      }
    }


    // Holiday hours for non-worked holidays (feriado no trabajado)
    // Check which holidays in the period were NOT worked by this employee.
    // No se pagan los anteriores al ingreso (todavía no era empleado) ni los que caen en un día de
    // vacaciones: ese día ya está pago en la línea "Vacaciones", que cuenta días corridos.
    const workedDates = new Set(timeEntries.map(te => te.date));
    const vacationDates = new Set(vacationAttendances.map(att => att.date));
    const periodHolidays = holidays.filter(h => h.date >= period.start_date && h.date <= period.end_date);
    const nonWorkedHolidays = periodHolidays.filter(h =>
      !workedDates.has(h.date) &&
      !vacationDates.has(h.date) &&
      !(emp.hire_date && h.date < emp.hire_date)
    );

    if (nonWorkedHolidays.length > 0) {
      // Use guild_hourly_rate from categoria if available; fallback to employee base hourly_rate
      const categoriaGuildRate = emp.category ? parseFloat(emp.category.guild_hourly_rate || 0) : 0;
      const baseHourlyRate = parseFloat(emp.hourly_rate || 0);
      const gRate = categoriaGuildRate > 0 ? categoriaGuildRate : baseHourlyRate;

      if (gRate > 0) {
        // Standard 8h per holiday
        const hoursPerHoliday = 8;
        const totalNonWorkedHolidayHours = nonWorkedHolidays.length * hoursPerHoliday;

        lines.push({
          concept_id: null,
          label: "Feriado NT",
          quantity: totalNonWorkedHolidayHours,
          rate: gRate,
          subtotal: r2(totalNonWorkedHolidayHours * gRate),
          line_type: "holiday",
        });
      }
    }

    // Medical leave days (only for jornalizados, weekdays Mon-Fri, excluding holidays)
    if (medicalLeaveAttendances.length > 0) {
      const categoriaGuildRate = emp.category ? parseFloat(emp.category.guild_hourly_rate || 0) : 0;
      const baseHourlyRate = parseFloat(emp.hourly_rate || 0);
      const mlRate = categoriaGuildRate > 0 ? categoriaGuildRate : baseHourlyRate;

      if (mlRate > 0) {
        const HOURS_PER_DAY = 8;
        let totalMedicalLeaveHours = 0;

        for (const att of medicalLeaveAttendances) {
          const dayOfWeek = new Date(att.date + 'T12:00:00').getDay(); // 0=Sun, 6=Sat
          if (dayOfWeek === 0 || dayOfWeek === 6) continue; // Skip weekends
          if (holidayDates.has(att.date)) continue; // Skip holidays (already paid)

          // Check if there's a TimeEntry for this day (partial work)
          const workedHours = timeEntries
            .filter(te => te.date === att.date)
            .reduce((sum, te) => sum + parseFloat(te.regular_hours || 0), 0);

          const complement = Math.max(0, HOURS_PER_DAY - workedHours);
          totalMedicalLeaveHours += complement;
        }

        if (totalMedicalLeaveHours > 0) {
          lines.push({
            concept_id: null,
            label: "Licencia Médica",
            quantity: r2(totalMedicalLeaveHours),
            rate: mlRate,
            subtotal: r2(totalMedicalLeaveHours * mlRate),
            line_type: "medical_leave",
          });
        }
      }
    }

    // Justified absence days (only for jornalizados, weekdays Mon-Fri, excluding holidays)
    if (justifiedAttendances.length > 0) {
      const categoriaGuildRate = emp.category ? parseFloat(emp.category.guild_hourly_rate || 0) : 0;
      const baseHourlyRate = parseFloat(emp.hourly_rate || 0);
      const jRate = categoriaGuildRate > 0 ? categoriaGuildRate : baseHourlyRate;

      if (jRate > 0) {
        const HOURS_PER_DAY = 8;
        let totalJustifiedHours = 0;

        for (const att of justifiedAttendances) {
          const dayOfWeek = new Date(att.date + 'T12:00:00').getDay(); // 0=Sun, 6=Sat
          if (dayOfWeek === 0 || dayOfWeek === 6) continue; // Skip weekends
          if (holidayDates.has(att.date)) continue; // Skip holidays (already paid)

          // Check if there's a TimeEntry for this day (partial work)
          const workedHours = timeEntries
            .filter(te => te.date === att.date)
            .reduce((sum, te) => sum + parseFloat(te.regular_hours || 0), 0);

          const complement = Math.max(0, HOURS_PER_DAY - workedHours);
          totalJustifiedHours += complement;
        }

        if (totalJustifiedHours > 0) {
          lines.push({
            concept_id: null,
            label: "Falta Justificada",
            quantity: r2(totalJustifiedHours),
            rate: jRate,
            subtotal: r2(totalJustifiedHours * jRate),
            line_type: "justified",
          });
        }
      }
    }
  }

  // Calculate gross
  const gross_amount = r2(lines.reduce((sum, l) => sum + l.subtotal, 0));

  return { lines, gross_amount, totalRegularHours: r2(totalRegularHours), totalOt50: r2(totalOt50), totalOt100: r2(totalOt100), lateCount };
}



/**
 * Detalle de un período `final` (liquidaciones finales de los egresos del mes): una entry por
 * egresado, con sus líneas separadas en remunerativo / indemnizatorio, descuentos, deuda
 * pendiente y los datos del egreso para volver a él. No se genera ni se cierra desde acá.
 */
async function getFinalByPeriod(req, res, period) {
  const entries = await db.PayrollEntry.findAll({
    where: { pay_period_id: period.id },
    include: [
      { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname", "dni", "hourly_rate", "pay_type", "monthly_salary", "position"] },
      { model: db.PayrollLine, as: "lines" },
      { model: db.PayrollAdjustment, as: "adjustments" },
    ],
    order: [
      [{ model: db.Employee, as: "employee" }, "lastname", "ASC"],
      [{ model: db.Employee, as: "employee" }, "name", "ASC"],
      [{ model: db.PayrollLine, as: "lines" }, "id", "ASC"],
    ],
  });
  const terminations = await db.EmployeeTermination.findAll({ where: { final_payroll_entry_id: { [Op.in]: entries.map((e) => e.id) } } });
  const terminationByEntry = new Map(terminations.map((t) => [t.final_payroll_entry_id, t]));

  const data = [];
  for (const entry of entries) {
    const plain = entry.toJSON();
    const termination = terminationByEntry.get(entry.id);
    const sumOf = (indemnity) => r2(plain.lines
      .filter((l) => INDEMNITY_LINE_TYPES.includes(l.line_type) === indemnity)
      .reduce((s, l) => s + Number(l.subtotal), 0));
    plain.remunerative_total = sumOf(false);
    plain.indemnity_total = sumOf(true);
    plain.termination = termination
      ? { id: termination.id, type: termination.type, status: termination.status, termination_date: termination.termination_date, debt_resolution: termination.debt_resolution }
      : null;
    plain.pending_debt = termination && entry.status !== "draft" ? await computePendingDebt(termination) : null;
    data.push(plain);
  }
  return res.status(200).json({ count: data.length, data, period });
}

/**
 * Liquidación del aguinaldo (período de tipo `sac`). Aparte de `generate` a propósito: ese motor
 * trae adelantos, cuotas de préstamo, horas y retroactivos por rango de fechas, y con un período
 * de todo el semestre se llevaría puestos los del semestre entero. Acá NUNCA se tocan adelantos
 * ni préstamos (PLAN_SAC.md §7/§8). Regenerable mientras la entry esté en borrador.
 */
async function generateSac(req, res, period) {
  const year = period.year;
  const semester = semesterOfMonth(period.month);

  const employees = await db.Employee.findAll({ where: { status: "active" } });
  const entriesByEmployee = await loadSemesterEntries({ year, semester, employeeIds: employees.map((e) => e.id) });
  const label = sacLabel(year, semester);
  const generated = [];

  for (const emp of employees) {
    const existing = await db.PayrollEntry.findOne({ where: { pay_period_id: period.id, employee_id: emp.id } });
    if (existing && existing.status !== "draft") continue;

    const entries = entriesByEmployee.get(emp.id) || [];
    const amount = hasSemesterEntry(entries, year, semester)
      ? computeEmployeeSac({ entries, hireDate: emp.hire_date, year, semester }).amount
      : 0;
    // Sin SAC y sin entry previa no hay nada que crear (empleado sin liquidaciones en el semestre).
    if (!existing && amount <= 0) continue;

    let extras = 0;
    let deds = 0;
    let deposits = 0;
    if (existing) {
      const adjustments = await db.PayrollAdjustment.findAll({ where: { payroll_entry_id: existing.id } });
      ({ extras, deds, deposits } = sumAdjustments(adjustments));
    }

    const gross_amount = r2(amount + extras);
    const payrollData = {
      total_regular_hours: 0,
      total_overtime_50_hours: 0,
      total_overtime_100_hours: 0,
      regular_amount: 0,
      overtime_50_amount: 0,
      overtime_100_amount: 0,
      gross_amount,
      advances_deducted: 0,
      loan_installments_deducted: 0,
      net_amount: computeNetAmount({ gross_amount, deds, deposits, advances_deducted: 0, loan_installments_deducted: 0 }),
      late_count: 0,
      absent_count: 0,
    };

    let entryId;
    if (existing) {
      const previousGross = existing.gross_amount;
      const previousNet = existing.net_amount;
      await existing.update(payrollData);
      entryId = existing.id;
      if (String(previousGross) !== String(existing.gross_amount)) {
        await recordAudit({
          entityType: "PayrollEntry",
          entityId: existing.id,
          action: "update",
          fieldChanged: "gross_amount",
          previousValue: previousGross,
          newValue: existing.gross_amount,
          amount: existing.gross_amount,
          context: { employee_id: emp.id, pay_period_id: period.id, previous_net_amount: previousNet, new_net_amount: existing.net_amount, trigger: "regenerate_sac" },
          userId: req.user?.id,
        });
      }
    } else {
      const newEntry = await db.PayrollEntry.create({ pay_period_id: period.id, employee_id: emp.id, ...payrollData });
      entryId = newEntry.id;
    }

    await db.PayrollLine.destroy({ where: { payroll_entry_id: entryId } });
    if (amount > 0) {
      await db.PayrollLine.create({
        payroll_entry_id: entryId,
        concept_id: null,
        label,
        quantity: 1,
        rate: amount,
        subtotal: amount,
        line_type: "sac",
      });
    }

    generated.push(await db.PayrollEntry.findByPk(entryId));
  }

  return res.status(201).json({ count: generated.length, data: generated });
}

/**
 * Detalle de un período SAC: las entries con el desglose del cálculo (mes elegido, días, premios
 * que cuentan y excluidos). Se calcula al vuelo y es solo para administración: no se persiste ni
 * va en el recibo ni en el portal del empleado (PLAN_SAC.md §6.3).
 */
async function getSacByPeriod(req, res, period) {
  const year = period.year;
  const semester = semesterOfMonth(period.month);

  const entries = await db.PayrollEntry.findAll({
    where: { pay_period_id: period.id },
    include: [
      { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname", "dni", "hourly_rate", "pay_type", "monthly_salary", "position", "hire_date"] },
      { model: db.PayrollLine, as: "lines", order: [["id", "ASC"]] },
      { model: db.PayrollAdjustment, as: "adjustments", order: [["id", "ASC"]] },
    ],
    order: [
      [{ model: db.Employee, as: "employee" }, "lastname", "ASC"],
      [{ model: db.Employee, as: "employee" }, "name", "ASC"],
    ],
  });

  const entriesByEmployee = await loadSemesterEntries({ year, semester, employeeIds: entries.map((e) => e.employee_id) });

  // Diferencias de este SAC ya cargadas en liquidaciones posteriores (§5): en qué quincena se
  // pagaron y en qué estado está esa liquidación.
  const adjustmentLines = await db.PayrollLine.findAll({
    where: { line_type: "sac_adjustment", source_period_id: period.id },
    attributes: ["subtotal"],
    include: [{
      model: db.PayrollEntry,
      as: "payrollEntry",
      attributes: ["employee_id", "status"],
      required: true,
      include: [{ model: db.PayPeriod, as: "payPeriod", attributes: ["id", "type", "month", "year"] }],
    }],
  });
  const adjustmentsByEmployee = new Map();
  for (const line of adjustmentLines) {
    const list = adjustmentsByEmployee.get(line.payrollEntry.employee_id) || [];
    list.push({
      amount: Number(line.subtotal),
      status: line.payrollEntry.status,
      period: line.payrollEntry.payPeriod,
    });
    adjustmentsByEmployee.set(line.payrollEntry.employee_id, list);
  }

  const data = entries.map((entry) => {
    const plain = entry.toJSON();
    const sac = computeEmployeeSac({
      entries: entriesByEmployee.get(entry.employee_id) || [],
      hireDate: entry.employee?.hire_date,
      year,
      semester,
    });
    plain.sac_breakdown = {
      year,
      semester,
      label: sacLabel(year, semester),
      calculated_amount: sac.amount,
      best_month: sac.bestMonth,
      best_amount: sac.bestAmount,
      computable_days: sac.computableDays,
      semester_days: sac.semesterDays,
      monthly: sac.monthly.map((m) => ({
        month: m.month,
        amount: m.amount,
        gross: m.gross,
        non_remunerative: m.nonRemunerative,
        retro_added: m.retroAdded,
        retro_removed: m.retroRemoved,
        sac_adjustments: m.sacAdjustments,
      })),
      bonuses: sac.bonuses,
    };

    // Un SAC ya liquidado (confirmed/paid) no se regenera: si el cálculo vivo da más que lo
    // liquidado más las diferencias ya cargadas, la diferencia queda pendiente para la próxima
    // liquidación del empleado.
    const paidAdjustments = adjustmentsByEmployee.get(entry.employee_id) || [];
    const paidTotal = r2(paidAdjustments.reduce((s, a) => s + a.amount, 0));
    const liquidated = (entry.lines || []).filter((l) => l.line_type === "sac").reduce((s, l) => s + Number(l.subtotal), 0);
    plain.sac_difference = {
      adjustments: paidAdjustments,
      adjustments_total: paidTotal,
      pending: entry.status === "draft" ? 0 : Math.max(0, r2(sac.amount - liquidated - paidTotal)),
    };
    return plain;
  });

  // Mientras la 2Q del mes de cierre no esté cerrada, al cálculo le puede faltar parte del mes: la
  // pantalla avisa que es una estimación (PLAN_APERTURA_SAC.md §3.4).
  const closingHalf = await db.PayPeriod.findOne({
    where: { year, month: period.month, type: "second_half" },
    attributes: ["status"],
  });
  const is_estimate = !closingHalf || closingHalf.status === "open";

  return res.status(200).json({ count: data.length, data, period, is_estimate });
}


module.exports = {
  /**
   * Get all payroll entries for a pay period.
   */
  // GET /payroll/employee/:employeeId/period-statuses — liviano, solo para saber en qué
  // quincenas un empleado puntual ya tiene una liquidación confirmada/pagada (el status del
  // PayPeriod es global y no alcanza para esto: un período puede seguir "open" en general
  // mientras ya está "paid" para un empleado específico). Lo usa el combo de reasignación de
  // adelantos para no ofrecer quincenas que ya no se pueden tocar para ese empleado.
  getPeriodStatusesByEmployee: async (req, res) => {
    try {
      const entries = await db.PayrollEntry.findAll({
        where: { employee_id: req.params.employeeId },
        attributes: ["id", "pay_period_id", "status"],
      });
      return res.status(200).json({ data: entries });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  getByPeriod: async (req, res) => {
    try {
      const period = await db.PayPeriod.findByPk(req.params.payPeriodId);
      if (!period) return res.status(404).json({ error: "Quincena no encontrada." });
      if (period.type === "sac") return await getSacByPeriod(req, res, period);
      if (period.type === "final") return await getFinalByPeriod(req, res, period);

      const entries = await db.PayrollEntry.findAll({
        where: { pay_period_id: period.id },
        include: [
          { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname", "dni", "hourly_rate", "pay_type", "monthly_salary", "position", "phone", "hire_date"] },
          { model: db.PayrollLine, as: "lines", order: [["id", "ASC"]] },
          { model: db.PayrollAdjustment, as: "adjustments", order: [["id", "ASC"]] },
        ],
        order: [
          [{ model: db.Employee, as: "employee" }, "lastname", "ASC"],
          [{ model: db.Employee, as: "employee" }, "name", "ASC"]
        ],
      });

      // Fetch attendance records for all employees in this period.
      // Monthly employees are liquidated once a month (in second_half, covering the whole month),
      // so their attendance range must span from day 1 of the month, not just the current quincena
      // (otherwise absences/licencias loaded in the first quincena get missed).
      const employeeIds = entries.map(e => e.employee_id);
      const monthStart = `${period.year}-${String(period.month).padStart(2, '0')}-01`;
      const payTypeByEmployeeId = {};
      entries.forEach(e => { payTypeByEmployeeId[e.employee_id] = e.employee?.pay_type; });

      // EmployeeRates con concepto de todos los empleados del período, para detectar líneas
      // que se pagaron a la tarifa general por no tener tarifa específica configurada
      // (ver fallback en generateFlexibleLines) y avisarlo en pantalla.
      const employeeRates = await db.EmployeeRate.findAll({
        where: { employee_id: { [Op.in]: employeeIds }, concept_id: { [Op.ne]: null } },
        attributes: ["employee_id", "concept_id"],
      });
      const rateKeySet = new Set(employeeRates.map(r => `${r.employee_id}-${r.concept_id}`));

      const attendanceRecords = await db.Attendance.findAll({
        where: {
          employee_id: { [Op.in]: employeeIds },
          date: { [Op.between]: [monthStart, period.end_date] },
        },
        order: [["date", "ASC"]],
      });

      // Group attendance by employee, keeping only dates within each employee's actual liquidation range
      const attendanceByEmployee = {};
      for (const record of attendanceRecords) {
        const empIsMonthly = payTypeByEmployeeId[record.employee_id] === "monthly";
        const rangeStart = (empIsMonthly && period.type === "second_half") ? monthStart : period.start_date;
        if (record.date < rangeStart || record.date > period.end_date) continue;

        if (!attendanceByEmployee[record.employee_id]) {
          attendanceByEmployee[record.employee_id] = [];
        }
        attendanceByEmployee[record.employee_id].push(record);
      }

      // Fetch active loans for all employees in this payroll
      const activeLoans = await db.Loan.findAll({
        where: {
          employee_id: { [Op.in]: employeeIds },
          status: "active",
        },
        attributes: ["id", "employee_id", "remaining_balance", "currency"],
      });

      // Group loans by employee
      const loansByEmployee = {};
      for (const loan of activeLoans) {
        if (!loansByEmployee[loan.employee_id]) {
          loansByEmployee[loan.employee_id] = [];
        }
        loansByEmployee[loan.employee_id].push(loan);
      }

      // Fetch salary advances applied to this period, to show payment method/date alongside advances_deducted
      const periodAdvances = await db.SalaryAdvance.findAll({
        where: {
          employee_id: { [Op.in]: employeeIds },
          pay_period_id: period.id,
          // Solo los que efectivamente descuentan: sin esto el detalle mostraba también los
          // anulados/pendientes aunque el neto no los contaba.
          ...deductibleAdvanceWhere(),
        },
        attributes: ["id", "employee_id", "amount", "payment_method", "date"],
        order: [["date", "ASC"]],
      });

      const advancesByEmployee = {};
      for (const advance of periodAdvances) {
        if (!advancesByEmployee[advance.employee_id]) {
          advancesByEmployee[advance.employee_id] = [];
        }
        advancesByEmployee[advance.employee_id].push(advance);
      }

      // Cuotas de préstamo ya descontadas en las liquidaciones de este período (mellizo del
      // bloque de arriba, pero indexado por payroll_entry_id directo — LoanInstallment ya
      // guarda ese vínculo cuando se descuenta, a diferencia de SalaryAdvance).
      const entryIds = entries.map((e) => e.id);
      const periodLoanInstallments = entryIds.length > 0
        ? await db.LoanInstallment.findAll({
          where: { payroll_entry_id: { [Op.in]: entryIds } },
          attributes: [
            "id", "loan_id", "payroll_entry_id", "installment_number", "principal_amount", "interest_amount", "total_amount",
            "kind", "status", "paid_amount", "carried_amount", "adjustment_reason",
          ],
          // currency viene del préstamo; exchange_rate/amount_ars/date del LoanPayment que la
          // descontó — para que el recibo pueda mostrar con qué cotización se convirtió una cuota
          // en dólares, trazable igual que en el detalle de movimientos del préstamo.
          include: [
            { model: db.Loan, as: "loan", attributes: ["id", "currency", "amount", "num_installments", "installment_amount"] },
            { model: db.LoanPayment, as: "payment", attributes: ["id", "exchange_rate", "amount_ars", "date"] },
          ],
          order: [["installment_number", "ASC"]],
        })
        : [];

      // Saldos postergados pendientes de cada préstamo, para avisarlo al cambiar la cuota.
      const queueRows = periodLoanInstallments.length > 0
        ? await db.LoanInstallment.findAll({
          where: { loan_id: { [Op.in]: periodLoanInstallments.map((i) => i.loan_id) }, kind: "carryover", status: "scheduled" },
          attributes: ["loan_id", "total_amount"],
        })
        : [];
      const deferredByLoan = new Map();
      for (const row of queueRows) {
        deferredByLoan.set(row.loan_id, r2((deferredByLoan.get(row.loan_id) || 0) + Number(row.total_amount)));
      }

      const loanInstallmentsByEntry = {};
      for (const inst of periodLoanInstallments) {
        if (inst.loan) inst.loan.setDataValue("deferred_balance", deferredByLoan.get(inst.loan_id) || 0);
        if (!loanInstallmentsByEntry[inst.payroll_entry_id]) {
          loanInstallmentsByEntry[inst.payroll_entry_id] = [];
        }
        loanInstallmentsByEntry[inst.payroll_entry_id].push(inst);
      }

      // Fetch approved PEP time entries in the quincena month range
      const pepTimeEntries = await db.TimeEntry.findAll({
        where: {
          employee_id: { [Op.in]: employeeIds },
          date: { [Op.between]: [monthStart, period.end_date] },
          is_plant_hours: true,
          status: "approved",
        }
      });

      // Attach attendance, active loan, and PEP summary info to each entry
      const enrichedEntries = entries.map(entry => {
        const plain = entry.toJSON();
        const empAttendance = attendanceByEmployee[entry.employee_id] || [];
        plain.attendance = empAttendance;
        // Días, no registros: un día puede tener varias faltas parciales.
        const absentDays = (status) => new Set(empAttendance.filter(a => a.status === status).map(a => a.date)).size;
        plain.absent_unjustified = absentDays("absent");
        plain.absent_justified = absentDays("justified");
        plain.medical_leave_count = empAttendance.filter(a => a.status === "medical_leave").length;
        plain.vacation_count = empAttendance.filter(a => a.status === "vacation").length;
        plain.perfect_attendance = empAttendance.length === 0;

        // Active loan indicator
        const empLoans = loansByEmployee[entry.employee_id] || [];
        plain.has_active_loan = empLoans.length > 0;
        plain.active_loans_count = empLoans.length;
        plain.total_remaining_usd = empLoans
          .filter(l => l.currency === 'USD')
          .reduce((sum, l) => sum + parseFloat(l.remaining_balance), 0);
        plain.total_remaining_ars = empLoans
          .filter(l => l.currency === 'ARS')
          .reduce((sum, l) => sum + parseFloat(l.remaining_balance), 0);

        // Individual advances deducted this period (payment method + date, for display)
        plain.advances = advancesByEmployee[entry.employee_id] || [];

        // Cuotas de préstamo fixed_installments descontadas en esta liquidación (para mostrar
        // detalle junto a loan_installments_deducted).
        plain.loanInstallments = loanInstallmentsByEntry[entry.id] || [];

        // Compute PEP hours breakdown
        const isMonthly = plain.employee?.pay_type === "monthly";
        const empPepEntries = pepTimeEntries.filter(te => {
          if (te.employee_id !== entry.employee_id) return false;
          if (isMonthly && period.type === "second_half") {
            return te.date >= monthStart && te.date <= period.end_date;
          }
          return te.date >= period.start_date && te.date <= period.end_date;
        });

        let pepOcaRegular = 0;
        let pepOcaOvertime50 = 0;
        let pepOcaOvertime100 = 0;
        let pepRegularRegular = 0;
        let pepRegularOvertime50 = 0;
        let pepRegularOvertime100 = 0;

        for (const te of empPepEntries) {
          if (te.generates_oca) {
            pepOcaRegular += parseFloat(te.regular_hours || 0);
            pepOcaOvertime50 += parseFloat(te.overtime_50_hours || 0);
            pepOcaOvertime100 += parseFloat(te.overtime_100_hours || 0);
          } else {
            pepRegularRegular += parseFloat(te.regular_hours || 0);
            pepRegularOvertime50 += parseFloat(te.overtime_50_hours || 0);
            pepRegularOvertime100 += parseFloat(te.overtime_100_hours || 0);
          }
        }

        // regular_hours ahora es la fuente de verdad de horas PEP para ambos pay_types
        // (antes se sumaban los recargos 50%/100% para mensualizados, como workaround
        // de que el formulario de carga de horas les congelaba el horario real).
        const ocaTot = pepOcaRegular;
        const regTot = pepRegularRegular;

        plain.pep_summary = {
          pep_oca: {
            regular_hours: pepOcaRegular,
            overtime_50_hours: pepOcaOvertime50,
            overtime_100_hours: pepOcaOvertime100,
            total: ocaTot
          },
          pep_regular: {
            regular_hours: pepRegularRegular,
            overtime_50_hours: pepRegularOvertime50,
            overtime_100_hours: pepRegularOvertime100,
            total: regTot
          },
          total_pep_hours: ocaTot + regTot
        };

        // Líneas que se pagaron a la tarifa general del empleado por no tener EmployeeRate
        // específica para ese concepto (ver fallback en generateFlexibleLines).
        const missingRateConcepts = new Map();
        for (const line of (entry.lines || [])) {
          if (!line.concept_id) continue;
          const key = `${entry.employee_id}-${line.concept_id}`;
          if (!rateKeySet.has(key) && !missingRateConcepts.has(line.concept_id)) {
            missingRateConcepts.set(line.concept_id, line.label);
          }
        }
        plain.rate_fallback_warnings = Array.from(missingRateConcepts, ([concept_id, label]) => ({ concept_id, label }));

        return plain;
      });

      return res.status(200).json({ count: enrichedEntries.length, data: enrichedEntries, period });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  /**
   * Get PayrollLines for a specific PayrollEntry.
   */
  getLines: async (req, res) => {
    try {
      const entry = await db.PayrollEntry.findByPk(req.params.id, {
        include: [
          { model: db.Employee, as: "employee", attributes: ["id", "name", "lastname", "dni", "pay_type"] },
        ],
      });
      if (!entry) return res.status(404).json({ error: "Liquidación no encontrada." });

      const lines = await db.PayrollLine.findAll({
        where: { payroll_entry_id: entry.id },
        include: [{ model: db.PayrollConcept, as: "concept", attributes: ["id", "name", "code"] }],
        order: [["id", "ASC"]],
      });

      return res.status(200).json({ data: lines, entry });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  /**
   * Generate payroll entries for all active employees in a pay period.
   * Uses new flexible engine if employee has EmployeeRates, fallback otherwise.
   */
  generate: async (req, res) => {
    try {
      const period = await db.PayPeriod.findByPk(req.params.payPeriodId);
      if (!period) return res.status(404).json({ error: "Quincena no encontrada." });
      if (period.status !== "open") return res.status(400).json({ error: "Solo se puede generar liquidación para quincenas abiertas." });
      // El aguinaldo tiene su propia liquidación: este motor trae adelantos, cuotas de préstamo,
      // horas y retroactivos por rango de fechas, y con un período de todo el semestre se llevaría
      // puestos los del semestre entero.
      if (period.type === "sac") return await generateSac(req, res, period);
      if (period.type === "final") {
        return res.status(400).json({ error: "La liquidación final se genera desde el egreso del empleado (pestaña Egreso), no desde Liquidaciones." });
      }

      // Cotización del dólar para las cuotas de préstamo en USD que venzan en esta corrida — se
      // resuelve una sola vez (memoizada acá) aunque varios empleados tengan cuota USD
      // (ver services/periodUsdRate.js).
      let usdRateResolution;
      let usdRateFailed = false;
      const resolveUsdRateForPeriod = async () => {
        if (usdRateResolution) return usdRateResolution;
        if (usdRateFailed) return null;
        usdRateResolution = await resolvePeriodUsdRate(period);
        usdRateFailed = !usdRateResolution;
        return usdRateResolution;
      };

      // Load holidays for the period
      const holidays = await db.Holiday.findAll({
        where: { date: { [Op.between]: [period.start_date, period.end_date] } },
      });

      // Load all concepts once, to name fallback lines when an employee has no specific
      // EmployeeRate configured for a concept (see generateFlexibleLines).
      const allConcepts = await db.PayrollConcept.findAll({ attributes: ["id", "name"] });
      const conceptsById = new Map(allConcepts.map(c => [c.id, c]));

      const whereClause = { status: "active" };
      if (period.type === "first_half") {
        // Mensualizados clásicos siguen excluidos de first_half (se liquidan una sola vez al
        // mes, en second_half). Jornalizados y quincenales fijos se liquidan en cada quincena.
        whereClause.pay_type = { [Op.in]: ["hourly", "biweekly_fixed"] };
      }
      let employees = await db.Employee.findAll({
        where: whereClause,
        include: [{ model: db.Category, as: "category", attributes: ["id", "name", "guild_hourly_rate", "guild_id"] }],
      });

      // Empleados con un egreso vigente cuyo último día ya entró en este período: no se generan
      // (PLAN_BAJA_QUINCENA_V2.md §1.3/D3). Pasada previa, ANTES del loop de generación: si el
      // loop de abajo aborta a mitad de camino (L1102/L1375 más abajo), los descartes ya hechos
      // acá quedan igual — son independientes de la generación que sigue (ver D4).
      const skipped = [];
      const terminations = await findCurrentTerminationsFor(
        employees.map((e) => e.id),
        { onOrBefore: period.end_date }
      );
      if (terminations.size > 0) {
        const terminatedIds = [...terminations.keys()];
        const existingEntries = await db.PayrollEntry.findAll({
          where: { pay_period_id: period.id, employee_id: { [Op.in]: terminatedIds } },
        });
        const entryByEmployee = new Map(existingEntries.map((e) => [e.employee_id, e]));
        for (const employeeId of terminatedIds) {
          const termination = terminations.get(employeeId);
          const emp = employees.find((e) => e.id === employeeId);
          const entry = entryByEmployee.get(employeeId);
          let removedDraft = false;
          let reason = "Tiene un egreso en curso cuyo último día entra en esta quincena.";
          if (entry && entry.status !== "draft") {
            reason = "Ya tiene una liquidación confirmada o pagada en esta quincena; no se toca.";
          } else if (entry) {
            const discardT = await db.sequelize.transaction();
            try {
              await discardDraftEntry(entry, { userId: req.user?.id, trigger: "payroll_generate_skip", transaction: discardT });
              await discardT.commit();
              removedDraft = true;
            } catch (discardError) {
              await discardT.rollback();
              throw discardError;
            }
          }
          skipped.push({
            employee_id: employeeId,
            employee_name: `${emp.name} ${emp.lastname}`,
            termination_date: termination.termination_date,
            termination_status: termination.status,
            removed_draft: removedDraft,
            reason,
          });
        }
        employees = employees.filter((e) => !terminations.has(e.id));
      }

      const generated = [];

      // Fetch rate changes for this period (pending = new, applied = already calculated but period still open)
      // Both should be included so re-generating the payroll recalculates retroactives correctly.
      const pendingRateChanges = await db.RateChange.findAll({
        where: { applied_in_period: period.id, status: { [Op.in]: ["pending", "applied"] } },
        include: [{ model: db.PayPeriod, as: "appliesFromPeriod" }]
      });

      for (const emp of employees) {
        // Check if already generated
        const existing = await db.PayrollEntry.findOne({
          where: { pay_period_id: period.id, employee_id: emp.id },
        });
        
        // Skip if already confirmed or paid
        if (existing && existing.status !== "draft") continue;

        const isMonthly = emp.pay_type === "monthly";
        
        let timeEntryDateRange;
        if (isMonthly && period.type === "second_half") {
          const monthStart = `${period.year}-${String(period.month).padStart(2, '0')}-01`;
          timeEntryDateRange = [monthStart, period.end_date];
        } else {
          timeEntryDateRange = [period.start_date, period.end_date];
        }

        // Sum approved time entries for this period
        const timeEntries = await db.TimeEntry.findAll({
          where: {
            employee_id: emp.id,
            date: { [Op.between]: timeEntryDateRange },
            status: "approved",
          },
        });

        // Query vacation, medical leave, absent (unjustified) and justified attendance records.
        // Use timeEntryDateRange (not period.start/end_date) so monthly employees in second_half
        // pick up records from the whole month, including the first quincena — same range used for timeEntries above.
        // Vacation/medical_leave/absent apply to both pay types (jornalizados via LCT 155b / mensualizados via LCT 155a + rate deductions).
        // Justified absences only affect jornalizados (mensualizados already covered by fixed salary, no change).
        const vacationAttendances = await db.Attendance.findAll({
          where: {
            employee_id: emp.id,
            date: { [Op.between]: timeEntryDateRange },
            status: "vacation",
          },
        });
        const medicalLeaveAttendances = await db.Attendance.findAll({
          where: {
            employee_id: emp.id,
            date: { [Op.between]: timeEntryDateRange },
            status: "medical_leave",
          },
        });
        const absentAttendances = await db.Attendance.findAll({
          where: {
            employee_id: emp.id,
            date: { [Op.between]: timeEntryDateRange },
            status: "absent",
          },
        });
        let justifiedAttendances = [];
        if (!isMonthly) {
          justifiedAttendances = await db.Attendance.findAll({
            where: {
              employee_id: emp.id,
              date: { [Op.between]: timeEntryDateRange },
              status: "justified",
            },
          });
        }

        // Check if employee has EmployeeRates or at least base salary configured
        const hasBaseSalary = parseFloat(emp.hourly_rate || 0) > 0 || parseFloat(emp.monthly_salary || 0) > 0;
        const rateCount = await db.EmployeeRate.count({ where: { employee_id: emp.id } });
        
        if (!hasBaseSalary && rateCount === 0) {
          return res.status(400).json({ error: `El empleado ${emp.name} ${emp.lastname} no tiene tarifas configuradas. Debe configurarle al menos el Sueldo Base o Tarifa por Hora en su perfil para poder liquidar.` });
        }
        const useFlexible = true;

        // Count absences (shared by both engines) — same range as timeEntries/attendance queries above
        const absences = await db.Attendance.count({
          where: {
            employee_id: emp.id,
            date: { [Op.between]: timeEntryDateRange },
            status: "absent",
          },
          distinct: true,
          col: "date",
        });

        // Sum advances for this period (shared by both engines).
        // Solo adelantos aprobados Y efectivamente pagados/entregados al empleado
        // deben restarse del neto — uno pending o approved-sin-pagar todavía no
        // significa que se le haya dado plata.
        const advances = await db.SalaryAdvance.findAll({
          where: {
            employee_id: emp.id,
            ...deductibleAdvanceWhere(),
            [Op.or]: [
              { pay_period_id: period.id },
              { pay_period_id: null, date: { [Op.between]: timeEntryDateRange } },
            ],
          },
        });
        const advances_deducted = advances.reduce((sum, a) => sum + parseFloat(a.amount), 0);

        // Link unassigned advances to this period
        const unassignedIds = advances.filter(a => !a.pay_period_id).map(a => a.id);
        if (unassignedIds.length > 0) {
          await db.SalaryAdvance.update(
            { pay_period_id: period.id },
            { where: { id: unassignedIds } }
          );
        }

        // Cuotas de préstamo `fixed_installments` que vencen en esta quincena o están atrasadas
        // (ver services/loanInstallmentDue.js) — mismo patrón que los adelantos de arriba: trae
        // tanto las ya vinculadas a ESTA liquidación (caso "regenerar") como las sueltas. Los efectos colaterales (crear LoanPayment, descontar capital, marcar
        // completado) se aplican más abajo, una sola vez, solo si la cuota sigue en "scheduled".
        const dueLoanInstallments = await findDueLoanInstallments({
          employeeId: emp.id,
          period,
          existingEntryId: existing ? existing.id : null,
        });
        // Las cuotas en USD (capital, interés y cuota en dólares, ver Loan.currency) se convierten
        // a pesos con la cotización de ESTA quincena, no la de su vencimiento original — por eso
        // una cuota atrasada usa la cotización de la quincena donde efectivamente se descuenta.
        const arsLoanInstallments = dueLoanInstallments.filter((i) => i.loan.currency !== "USD");
        const usdLoanInstallments = dueLoanInstallments.filter((i) => i.loan.currency === "USD");
        // Una cuota ya vinculada suma lo que realmente se descontó (una parcial, menos; una
        // postergada, nada): regenerar respeta el cambio que hizo el administrativo.
        const arsLoanDeducted = arsLoanInstallments.reduce((sum, i) => sum + installmentDeductionAmount(i), 0);
        const usdLoanDeductedUsd = usdLoanInstallments.reduce((sum, i) => sum + installmentDeductionAmount(i), 0);

        let usdRate = null;
        if (usdLoanDeductedUsd > 0) {
          const resolved = await resolveUsdRateForPeriod();
          if (!resolved) {
            return res.status(400).json({ error: "No se pudo obtener la cotización del dólar; cargala a mano desde el detalle de la quincena y volvé a generar." });
          }
          usdRate = resolved.rate;
        }
        const usdLoanDeductedArs = usdRate ? r2(usdLoanDeductedUsd * usdRate) : 0;
        const loan_installments_deducted = r2(arsLoanDeducted + usdLoanDeductedArs);

        let payrollData;

        // Calculate Retroactives if employee has a guild
        let retroactiveLines = [];
        if (emp.category && emp.category.guild_id) {
          const empRateChanges = pendingRateChanges.filter(rc => rc.guild_id === emp.category.guild_id);
          for (const rc of empRateChanges) {
            const affectedPeriods = await db.PayPeriod.findAll({
              where: {
                start_date: { [Op.gte]: rc.appliesFromPeriod.start_date },
                end_date: { [Op.lt]: period.start_date },
                // El período SAC abarca el semestre entero y entraría en el rango: el aguinaldo
                // no lleva retroactivo (su diferencia se resuelve aparte, PLAN_SAC.md §5.3).
                type: { [Op.notIn]: NON_QUINCENA_TYPES }
              }
            });
            const periodIds = affectedPeriods.map(p => p.id);

            const prevEntries = await db.PayrollEntry.findAll({
              where: { employee_id: emp.id, pay_period_id: { [Op.in]: periodIds } },
              include: [{
                model: db.PayrollLine, as: "lines",
                where: rc.concept_id ? { concept_id: rc.concept_id } : undefined,
                required: false
              }]
            });

            for (const pEntry of prevEntries) {
              const srcPeriod = affectedPeriods.find(p => p.id === pEntry.pay_period_id);
              const pName = srcPeriod ? `${srcPeriod.type === 'first_half' ? '1Q' : '2Q'} ${srcPeriod.month}/${srcPeriod.year}` : '';

              if (pEntry.lines && pEntry.lines.length > 0) {
                for (const line of pEntry.lines) {
                  // Only exclude previous retroactives from being compounded
                  if (line.line_type === "retroactive") continue;
                  // Las diferencias de aguinaldo no son remuneración: no se les aplica el aumento.
                  if (line.line_type === "sac" || line.line_type === "sac_adjustment") continue;

                  const diff = r2(parseFloat(line.subtotal) * (parseFloat(rc.percentage) / 100));
                  if (diff > 0) {
                    retroactiveLines.push({
                      concept_id: rc.concept_id,
                      label: `Retroactivo ${rc.percentage}% - ${pName} (${line.label})`,
                      quantity: line.quantity,
                      rate: r2(parseFloat(line.rate) * (parseFloat(rc.percentage) / 100)),
                      subtotal: diff,
                      line_type: "retroactive",
                      source_period_id: pEntry.pay_period_id
                    });
                  }
                }
              } else if (!rc.concept_id) {
                // Legacy Fallback Engine: No lines generated for regular haberes
                const baseAmount = parseFloat(pEntry.regular_amount || 0) + parseFloat(pEntry.overtime_50_amount || 0) + parseFloat(pEntry.overtime_100_amount || 0);
                if (baseAmount > 0) {
                  const diff = r2(baseAmount * (parseFloat(rc.percentage) / 100));
                  if (diff > 0) {
                    retroactiveLines.push({
                      concept_id: null,
                      label: `Retroactivo ${rc.percentage}% - ${pName} (Haberes)`,
                      quantity: 1,
                      rate: diff,
                      subtotal: diff,
                      line_type: "retroactive",
                      source_period_id: pEntry.pay_period_id
                    });
                  }
                }
              }
            }
          }
        }

        if (useFlexible) {
          // ===== NEW FLEXIBLE ENGINE =====
          const result = await generateFlexibleLines(emp, period, timeEntries, holidays, vacationAttendances, medicalLeaveAttendances, justifiedAttendances, absentAttendances, conceptsById);
          
          // Append retroactives
          result.lines = [...result.lines, ...retroactiveLines];
          const retro_amount = r2(retroactiveLines.reduce((s, l) => s + l.subtotal, 0));
          result.gross_amount = r2(result.gross_amount + retro_amount);

          // Diferencias de aguinaldo (PLAN_SAC.md §5): "siguiente liquidación" tras el semestre y
          // retroactivos devengados en un semestre cuyo SAC ya se liquidó. Va en esta misma
          // liquidación como línea `sac_adjustment`; se recalcula si se regenera en borrador.
          const existingAdjustments = existing
            ? await db.PayrollAdjustment.findAll({ where: { payroll_entry_id: existing.id } })
            : [];
          // El bruto de esta liquidación incluye los premios (extras): el cálculo del SAC les resta
          // los no remunerativos, así que tienen que estar sumados.
          const sacGrossAmount = r2(result.gross_amount + sumAdjustments(existingAdjustments).extras);
          const sacAdjustmentLines = await buildSacAdjustmentLines({
            employee: emp,
            period,
            lines: result.lines,
            grossAmount: sacGrossAmount,
            adjustments: existingAdjustments.map((a) => ({ type: a.type, label: a.label, amount: a.amount, is_remunerative: a.is_remunerative })),
            excludeEntryId: existing ? existing.id : null,
          });
          result.lines = [...result.lines, ...sacAdjustmentLines];
          result.gross_amount = r2(result.gross_amount + sacAdjustmentLines.reduce((s, l) => s + l.subtotal, 0));

          // Get existing adjustments if entry exists
          const { extras, deds, deposits } = sumAdjustments(existingAdjustments);

          const gross_amount = r2(result.gross_amount + extras);
          const net_amount = computeNetAmount({ gross_amount, deds, deposits, advances_deducted, loan_installments_deducted });

          payrollData = {
            total_regular_hours: result.totalRegularHours,
            total_overtime_50_hours: result.totalOt50,
            total_overtime_100_hours: result.totalOt100,
            regular_amount: r2(result.lines.filter(l => l.line_type === "regular" || l.line_type === "fixed").reduce((s, l) => s + l.subtotal, 0)),
            overtime_50_amount: r2(result.lines.filter(l => l.line_type === "extras_50").reduce((s, l) => s + l.subtotal, 0)),
            overtime_100_amount: r2(result.lines.filter(l => l.line_type === "extras_100").reduce((s, l) => s + l.subtotal, 0)),
            gross_amount,
            advances_deducted,
            loan_installments_deducted,
            net_amount,
            late_count: result.lateCount,
            absent_count: absences,
          };

          let entryId;
          if (existing) {
            const previousGross = existing.gross_amount;
            const previousNet = existing.net_amount;
            await existing.update(payrollData);
            entryId = existing.id;

            if (String(previousGross) !== String(existing.gross_amount)) {
              await recordAudit({
                entityType: "PayrollEntry",
                entityId: existing.id,
                action: "update",
                fieldChanged: "gross_amount",
                previousValue: previousGross,
                newValue: existing.gross_amount,
                amount: existing.gross_amount,
                context: { employee_id: emp.id, pay_period_id: period.id, previous_net_amount: previousNet, new_net_amount: existing.net_amount, trigger: "regenerate" },
                userId: req.user?.id,
              });
            }
          } else {
            const newEntry = await db.PayrollEntry.create({
              pay_period_id: period.id,
              employee_id: emp.id,
              ...payrollData,
            });
            entryId = newEntry.id;
          }

          await db.PayrollLine.destroy({ where: { payroll_entry_id: entryId } });
          for (const line of result.lines) {
            await db.PayrollLine.create({
              payroll_entry_id: entryId,
              ...line,
            });
          }

          // Efectos colaterales de las cuotas de préstamo que vencen ahora — solo una vez por
          // cuota (si ya no está pendiente es porque una corrida anterior la cobró, o el
          // administrativo la cambió; sumar lo descontado arriba es correcto, repetirlo no).
          // Una misma liquidación puede traer varias cuotas del mismo préstamo (cuotas atrasadas o
          // mensualizados): cada `inst.loan` es una instancia distinta, así que se unifican para no
          // pisar el saldo con un valor viejo.
          const loansById = new Map();
          for (const inst of dueLoanInstallments) {
            if (inst.status !== "scheduled") continue;
            if (!loansById.has(inst.loan_id)) loansById.set(inst.loan_id, inst.loan);
            inst.loan = loansById.get(inst.loan_id);

            const isUsdInstallment = inst.loan.currency === "USD";
            const notes = buildPaymentNotes({ loan: inst.loan, installment: inst, paidAmount: inst.total_amount, usdRate });

            const payment = await db.LoanPayment.create({
              loan_id: inst.loan_id,
              loan_installment_id: inst.id,
              payroll_entry_id: entryId,
              amount: inst.total_amount,
              exchange_rate: isUsdInstallment ? usdRate : null,
              amount_ars: isUsdInstallment ? r2(Number(inst.total_amount) * usdRate) : null,
              date: period.end_date,
              notes,
            });

            await inst.update({
              status: "deducted",
              payroll_entry_id: entryId,
              deducted_at: period.end_date,
              loan_payment_id: payment.id,
              paid_amount: inst.total_amount,
              paid_principal_amount: inst.principal_amount,
              paid_interest_amount: inst.interest_amount,
            });

            const loanRow = inst.loan;
            await loanRow.update({ remaining_balance: r2(Number(loanRow.remaining_balance) - Number(inst.principal_amount)) });
          }
          for (const loanRow of loansById.values()) {
            await refreshLoanStatus(loanRow);
          }

          const savedEntry = await db.PayrollEntry.findByPk(entryId);
          generated.push(savedEntry);
        } else {
          return res.status(400).json({ error: `El empleado ${emp.name} ${emp.lastname} no tiene tarifas configuradas. Debe configurarle al menos el Sueldo Base o Tarifa por Hora en su perfil para poder liquidar.` });
        }
      }

      // Mark rate changes as applied
      for (const rc of pendingRateChanges) {
         await rc.update({ status: 'applied' });
      }

      return res.status(201).json({ count: generated.length, data: generated, skipped });
    } catch (error) {
      if (error instanceof PayrollEntryDiscardError) return res.status(error.status).json({ error: error.message });
      return sendServerError(res, error);
    }
  },

  /**
   * Update a payroll entry manually (extra payments, deductions, notes).
   */
  update: async (req, res) => {
    try {
      const entry = await db.PayrollEntry.findByPk(req.params.id);
      if (!entry) return res.status(404).json({ error: "Liquidación no encontrada." });
      if (entry.status === "paid") return res.status(400).json({ error: "No se puede editar una liquidación ya pagada." });

      const { notes } = req.body;

      // When editing notes, we don't recalculate everything unless needed, but let's recalculate gross and net just in case
      // from the existing adjustments, lines and advances
      
      const adjustments = await db.PayrollAdjustment.findAll({ where: { payroll_entry_id: entry.id } });
      const { extras, deds, deposits } = sumAdjustments(adjustments);

      const lines = await db.PayrollLine.findAll({ where: { payroll_entry_id: entry.id } });
      let linesGross = 0;
      if (lines.length > 0) {
        linesGross = lines.reduce((s, l) => s + parseFloat(l.subtotal), 0);
      } else {
        linesGross = parseFloat(entry.regular_amount) + parseFloat(entry.overtime_50_amount) + parseFloat(entry.overtime_100_amount);
      }

      const gross_amount = r2(linesGross + extras);
      const net_amount = computeNetAmount({
        gross_amount,
        deds,
        deposits,
        advances_deducted: entry.advances_deducted,
        loan_installments_deducted: entry.loan_installments_deducted,
      });

      await entry.update({
        gross_amount,
        net_amount,
        notes: notes !== undefined ? notes : entry.notes,
      });

      return res.status(200).json({ data: entry });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // DELETE /payroll/:id — botón "Eliminar borrador" de Quincenas. A diferencia de confirm/pay,
  // funciona con la quincena cerrada (D1 de PLAN_BAJA_QUINCENA_V2.md): es un borrador, nunca se
  // pagó. Solo se rechaza con la quincena `paid`.
  destroy: async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
      const entry = await db.PayrollEntry.findByPk(req.params.id, {
        include: [{ model: db.PayPeriod, as: "payPeriod" }],
        transaction: t,
      });
      if (!entry) {
        await t.rollback();
        return res.status(404).json({ error: "Liquidación no encontrada." });
      }
      if (entry.payPeriod.status === "paid") {
        await t.rollback();
        return res.status(400).json({ error: "No se puede eliminar una liquidación de una quincena ya pagada." });
      }

      const summary = await discardDraftEntry(entry, { userId: req.user?.id, trigger: "manual", transaction: t });
      await t.commit();
      return res.status(200).json({ data: summary });
    } catch (error) {
      await t.rollback();
      if (error instanceof PayrollEntryDiscardError) return res.status(error.status).json({ error: error.message });
      return sendServerError(res, error);
    }
  },

  confirm: async (req, res) => {
    try {
      const entry = await db.PayrollEntry.findByPk(req.params.id);
      if (!entry) return res.status(404).json({ error: "Liquidación no encontrada." });
      if (entry.status !== "draft") return res.status(400).json({ error: "Solo se pueden confirmar liquidaciones en borrador." });
      const blocked = sacPaymentBlockedReason(await db.PayPeriod.findByPk(entry.pay_period_id));
      if (blocked) return res.status(400).json({ error: blocked });

      // La liquidación final de un egreso cobra los préstamos al confirmar (services/finalPayrollService.js).
      if (await findTerminationOfEntry(entry.id)) {
        const confirmed = await confirmFinalEntry(entry, { userId: req.user?.id });
        return res.status(200).json({ data: confirmed });
      }

      await entry.update({ status: "confirmed" });
      return res.status(200).json({ data: entry });
    } catch (error) {
      if (error instanceof FinalPayrollError) return res.status(error.status).json({ error: error.message });
      return sendServerError(res, error);
    }
  },

  pay: async (req, res) => {
    try {
      const entry = await db.PayrollEntry.findByPk(req.params.id);
      if (!entry) return res.status(404).json({ error: "Liquidación no encontrada." });
      if (entry.status !== "confirmed") return res.status(400).json({ error: "La liquidación debe estar confirmada para poder pagarse." });
      const blocked = sacPaymentBlockedReason(await db.PayPeriod.findByPk(entry.pay_period_id));
      if (blocked) return res.status(400).json({ error: blocked });

      await entry.update({ status: "paid", paid_at: new Date() });
      // Pagar la liquidación final corta el acceso al portal y, sin deuda, cierra el egreso.
      await onFinalEntryPaid(entry, { userId: req.user?.id });
      return res.status(200).json({ data: entry });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  /**
   * Attach (or replace) the employee's signature on an already-paid payroll entry.
   * Decoupled from `pay`: can be captured right after paying individually, or later,
   * regardless of whether the entry was paid individually or via the pay period's bulk close.
   */
  attachSignature: async (req, res) => {
    try {
      const entry = await db.PayrollEntry.findByPk(req.params.id);
      if (!entry) return res.status(404).json({ error: "Liquidación no encontrada." });
      if (entry.status !== "paid") return res.status(400).json({ error: "Solo se puede firmar una liquidación ya pagada." });

      const signatureFile = req.files?.signature?.[0];
      if (!signatureFile) return res.status(400).json({ error: "Falta el archivo de firma." });

      const url = await uploadToR2(signatureFile, "signatures/payroll");
      await entry.update({
        signature_url: url,
        signature_key: url.replace(`${process.env.STORAGE_PUBLIC_URL}/`, ""),
        signature_name: signatureFile.originalname,
        signed_at: new Date(),
        signed_by: req.user?.id,
      });

      return res.status(200).json({ data: entry });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};

// El cálculo de la liquidación de un egreso (services/terminationCalculationService.js) reutiliza
// el motor de líneas con un período sintético recortado hasta la fecha de egreso.
module.exports.generateFlexibleLines = generateFlexibleLines;
