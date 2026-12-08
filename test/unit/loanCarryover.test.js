"use strict";
// Lógica pura de las cuotas flexibles (services/loanCarryover.js) y la regla de la cola en la
// liquidación por baja (services/loanSettlement.js).
const { splitPayment, buildCarryoverQueue, installmentDeductionAmount } = require("../../services/loanCarryover");
const { previewLoanSettlement } = require("../../services/loanSettlement");
const { quincenaIndex } = require("../../services/loanAmortizationService");

const loan = (overrides = {}) => ({ id: 1, installment_amount: 10000, installment_frequency: "biweekly", ...overrides });

// Cuota del plan original; `paid` marca cuánto se cobró de ella (menos que el total = parcial/postergada).
function planned(number, [year, month, half], { interest = 0, total = 10000, paid } = {}) {
  const row = {
    installment_number: number, kind: "planned", status: "scheduled",
    due_year: year, due_month: month, due_period_type: half,
    principal_amount: total - interest, interest_amount: interest, total_amount: total,
  };
  if (paid === undefined) return row;
  const split = splitPayment(row, paid);
  return {
    ...row,
    status: paid === total ? "deducted" : paid > 0 ? "partial" : "deferred",
    payroll_entry_id: number,
    paid_amount: paid,
    paid_interest_amount: split.paidInterest,
    paid_principal_amount: split.paidPrincipal,
  };
}

// Cuota de la cola ya cobrada (o postergada) en una liquidación.
function collected(number, due, { total = 10000, paid = total, interest = 0 } = {}) {
  return { ...planned(number, due, { total, interest, paid }), kind: "carryover" };
}

const totals = (queue) => queue.map((r) => r.total_amount);
const dues = (queue) => queue.map((r) => [r.due_year, r.due_month, r.due_period_type]);

describe("splitPayment", () => {
  const row = { total_amount: "10000.00", interest_amount: "1000.00" };

  it("imputa primero el interés y después el capital", () => {
    expect(splitPayment(row, 5000)).toEqual({ paidInterest: 1000, paidPrincipal: 4000, carriedInterest: 0, carriedPrincipal: 5000 });
  });

  it("un pago menor que el interés no toca el capital", () => {
    expect(splitPayment(row, 400)).toEqual({ paidInterest: 400, paidPrincipal: 0, carriedInterest: 600, carriedPrincipal: 9000 });
  });

  it("con cero manda toda la cuota a la cola", () => {
    expect(splitPayment(row, 0)).toEqual({ paidInterest: 0, paidPrincipal: 0, carriedInterest: 1000, carriedPrincipal: 9000 });
  });

  it("no arrastra errores de redondeo con centavos", () => {
    expect(splitPayment({ total_amount: "0.30", interest_amount: "0.10" }, 0.2))
      .toEqual({ paidInterest: 0.1, paidPrincipal: 0.1, carriedInterest: 0, carriedPrincipal: 0.1 });
  });

  it("rechaza un importe negativo o mayor que la cuota", () => {
    expect(() => splitPayment(row, -1)).toThrow(/fuera del rango/);
    expect(() => splitPayment(row, 10000.01)).toThrow(/fuera del rango/);
  });
});

describe("buildCarryoverQueue", () => {
  it("sin cuotas parciales ni postergadas no arma cola", () => {
    const installments = [planned(1, [2026, 3, "first_half"], { paid: 10000 }), planned(2, [2026, 3, "second_half"])];

    expect(buildCarryoverQueue({ loan: loan(), installments })).toEqual([]);
  });

  it("dos medias cuotas suman una sola cuota completa al final del plan", () => {
    const installments = [
      planned(1, [2026, 3, "first_half"], { paid: 5000 }),
      planned(2, [2026, 3, "second_half"], { paid: 5000 }),
      planned(3, [2026, 4, "first_half"]),
    ];

    const queue = buildCarryoverQueue({ loan: loan(), installments });

    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      loan_id: 1, installment_number: 4, kind: "carryover", status: "scheduled",
      due_year: 2026, due_month: 4, due_period_type: "second_half",
      principal_amount: 10000, interest_amount: 0, total_amount: 10000, remaining_principal_after: 0,
    });
  });

  it("corta la cola en cuotas del valor de la regular y la última puede ser menor", () => {
    const installments = [
      planned(1, [2026, 3, "first_half"], { paid: 0 }),
      planned(2, [2026, 3, "second_half"], { paid: 3000 }),
      planned(3, [2026, 4, "first_half"], { paid: 0 }),
    ];

    const queue = buildCarryoverQueue({ loan: loan(), installments });

    expect(totals(queue)).toEqual([10000, 10000, 7000]);
    expect(queue.map((r) => r.installment_number)).toEqual([4, 5, 6]);
    expect(queue.map((r) => r.remaining_principal_after)).toEqual([17000, 7000, 0]);
  });

  it("conserva el interés y el capital en el orden en que se generaron", () => {
    const installments = [
      planned(1, [2026, 3, "first_half"], { interest: 2000, paid: 0 }),
      planned(2, [2026, 3, "second_half"], { interest: 1000, paid: 0 }),
    ];

    const queue = buildCarryoverQueue({ loan: loan({ installment_amount: 15000 }), installments });

    expect(queue.map((r) => [r.interest_amount, r.principal_amount])).toEqual([[3000, 12000], [0, 5000]]);
  });

  it("en quincenal alterna 1ª y 2ª quincena pasando de año", () => {
    const installments = [planned(1, [2026, 12, "first_half"], { paid: 0 }), planned(2, [2026, 12, "second_half"], { paid: 0 })];

    const queue = buildCarryoverQueue({ loan: loan(), installments });

    expect(dues(queue)).toEqual([[2027, 1, "first_half"], [2027, 1, "second_half"]]);
  });

  it("en mensual avanza un mes por cuota en la misma quincena del plan", () => {
    const installments = [
      planned(1, [2026, 11, "first_half"], { paid: 0 }),
      planned(2, [2026, 12, "first_half"], { paid: 0 }),
    ];

    const queue = buildCarryoverQueue({ loan: loan({ installment_frequency: "monthly" }), installments });

    expect(dues(queue)).toEqual([[2027, 1, "first_half"], [2027, 2, "first_half"]]);
  });

  it("a un mensualizado la cola le vence siempre en la 2ª quincena", () => {
    const installments = [planned(1, [2026, 3, "second_half"], { paid: 0 })];

    const queue = buildCarryoverQueue({ loan: loan({ installment_frequency: "monthly" }), installments });

    expect(dues(queue)).toEqual([[2026, 4, "second_half"]]);
  });

  it("no vence en la quincena de la liquidación que tomó la decisión, aunque la cuota fuera atrasada", () => {
    const installments = [planned(1, [2026, 3, "first_half"], { paid: 0 })];
    const notBeforeIndex = quincenaIndex(2026, 5, "first_half");

    expect(dues(buildCarryoverQueue({ loan: loan(), installments, notBeforeIndex }))).toEqual([[2026, 5, "second_half"]]);
    expect(dues(buildCarryoverQueue({ loan: loan({ installment_frequency: "monthly" }), installments, notBeforeIndex })))
      .toEqual([[2026, 6, "first_half"]]);
  });

  it("descuenta lo que ya cobraron las cuotas de la cola y sigue a continuación de ellas", () => {
    const installments = [
      planned(1, [2026, 3, "first_half"], { paid: 0 }),
      planned(2, [2026, 3, "second_half"], { paid: 0 }),
      collected(3, [2026, 4, "first_half"]),
    ];

    const queue = buildCarryoverQueue({ loan: loan(), installments });

    expect(totals(queue)).toEqual([10000]);
    expect(queue[0]).toMatchObject({ installment_number: 4, due_month: 4, due_period_type: "second_half" });
  });

  it("lo no pagado de una cuota de la cola vuelve al final", () => {
    const installments = [
      planned(1, [2026, 3, "first_half"], { paid: 0 }),
      collected(2, [2026, 3, "second_half"], { paid: 4000 }),
    ];

    const queue = buildCarryoverQueue({ loan: loan(), installments });

    expect(totals(queue)).toEqual([6000]);
    expect(queue[0]).toMatchObject({ installment_number: 3, due_month: 4, due_period_type: "first_half" });
  });

  it("reemplaza las cuotas de la cola todavía pendientes en vez de sumarse a ellas", () => {
    const installments = [
      planned(1, [2026, 3, "first_half"], { paid: 5000 }),
      { ...planned(2, [2026, 3, "second_half"], { total: 5000 }), kind: "carryover" },
    ];

    const queue = buildCarryoverQueue({ loan: loan(), installments });

    expect(totals(queue)).toEqual([5000]);
    expect(queue[0].installment_number).toBe(2);
  });

  it("falla si la cola ya cobró más de lo que las cuotas le mandaron", () => {
    const installments = [planned(1, [2026, 3, "first_half"], { paid: 10000 }), collected(2, [2026, 3, "second_half"])];

    expect(() => buildCarryoverQueue({ loan: loan(), installments })).toThrow(/ya se cobró en una liquidación posterior/);
  });
});

describe("installmentDeductionAmount", () => {
  it("una pendiente descuenta el total, una parcial lo pagado y una postergada nada", () => {
    expect(installmentDeductionAmount({ status: "scheduled", total_amount: "10000.00" })).toBe(10000);
    expect(installmentDeductionAmount({ status: "partial", total_amount: "10000.00", paid_amount: "4000.00" })).toBe(4000);
    expect(installmentDeductionAmount({ status: "deferred", total_amount: "10000.00", paid_amount: "0.00" })).toBe(0);
    expect(installmentDeductionAmount({ status: "deducted", total_amount: "10000.00", paid_amount: null })).toBe(10000);
  });
});

describe("previewLoanSettlement con saldos postergados", () => {
  it("cobra completas las cuotas de la cola aunque venzan en el futuro, y las del plan sin interés", () => {
    const future = { due_year: 2027, due_month: 1, due_period_type: "first_half", principal_amount: 9000, interest_amount: 1000, total_amount: 10000 };

    const preview = previewLoanSettlement(
      { installment_frequency: "biweekly", currency: "ARS" },
      [{ ...future, kind: "planned" }, { ...future, kind: "carryover" }],
      "2026-03-10"
    );

    expect(preview.rows.map((r) => r.amount)).toEqual([9000, 10000]);
    expect(preview.interest_waived_total).toBe(1000);
  });
});

describe("buildCarryoverQueue con intereses aplicados", () => {
  const interest = (id, amount, extra = {}) => ({
    id, interest_amount: amount, base_type: "fixed_amount", status: "active", createdAt: "2026-04-01", ...extra,
  });
  const deferred = (number, month, at) => ({ ...planned(number, [2026, month, "first_half"], { paid: 0 }), adjusted_at: at });

  it("suma el interés al final de lo postergado, como interés y sin capital", () => {
    const queue = buildCarryoverQueue({ loan: loan(), installments: [deferred(1, 3, "2026-03-15")], interestApplications: [interest(1, 500)] });

    expect(queue.map((r) => [r.principal_amount, r.interest_amount])).toEqual([[10000, 0], [0, 500]]);
  });

  it("ordena por fecha: lo postergado después del interés va a continuación", () => {
    const installments = [deferred(1, 3, "2026-03-15"), deferred(2, 4, "2026-04-15")];

    const queue = buildCarryoverQueue({ loan: loan(), installments, interestApplications: [interest(1, 4000)] });

    expect(queue.map((r) => [r.principal_amount, r.interest_amount])).toEqual([[10000, 0], [6000, 4000], [4000, 0]]);
  });

  it("ignora los intereses anulados y los de préstamos a discreción", () => {
    const applications = [interest(1, 500, { status: "cancelled" }), interest(2, 700, { base_type: "remaining_balance" })];

    const queue = buildCarryoverQueue({ loan: loan(), installments: [deferred(1, 3, "2026-03-15")], interestApplications: applications });

    expect(totals(queue)).toEqual([10000]);
  });
});
