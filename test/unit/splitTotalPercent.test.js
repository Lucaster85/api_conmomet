"use strict";
// Reparto de "Facturar un % del total del presupuesto" (PLAN_ANTICIPO_ACTUALIZACION.md etapa 4, FLOWS.md §112): primero materiales, después mano de obra.
const { splitTotalPercent } = require("../../services/billingMath");

const balances = (materials, labor) => ({ materials, labor });

describe("splitTotalPercent", () => {
  it("el ejemplo del plan: 50% de 6 M de materiales + 14 M de mano de obra son 6 M + 4 M", () => {
    expect(splitTotalPercent({ total: 20000000, balances: balances(6000000, 14000000), percent: 50 })).toEqual({
      total: 20000000, percent: 50, amount: 10000000, parts: { materials: 6000000, labor: 4000000 },
    });
  });

  it("una segunda factura del 25% cae entera en mano de obra: materiales ya no tiene saldo", () => {
    expect(splitTotalPercent({ total: 20000000, balances: balances(0, 10000000), percent: 25 })).toMatchObject({
      amount: 5000000, parts: { materials: 0, labor: 5000000 },
    });
  });

  it("el % es sobre el total, no sobre el saldo: el 25% de 20 M son 5 M aunque ya se haya facturado algo", () => {
    const result = splitTotalPercent({ total: 20000000, balances: balances(1000000, 9000000), percent: 25 });
    expect(result.amount).toBe(5000000);
    expect(result.parts).toEqual({ materials: 1000000, labor: 4000000 });
  });

  it("si el % es chico, todo va a materiales", () => {
    expect(splitTotalPercent({ total: 20000000, balances: balances(6000000, 14000000), percent: 10 }).parts).toEqual({ materials: 2000000, labor: 0 });
  });

  it("sin materiales, todo va a mano de obra", () => {
    expect(splitTotalPercent({ total: 14000000, balances: balances(0, 14000000), percent: 40 }).parts).toEqual({ materials: 0, labor: 5600000 });
  });

  it("con el monto en lugar del %: el % se recalcula a 4 decimales", () => {
    expect(splitTotalPercent({ total: 20000000, balances: balances(6000000, 14000000), amount: 7500000 })).toMatchObject({ percent: 37.5, amount: 7500000, parts: { materials: 6000000, labor: 1500000 } });
    expect(splitTotalPercent({ total: 300, balances: balances(100, 200), amount: 100 }).percent).toBe(33.3333);
  });

  it("las partes suman EXACTO el monto aunque el reparto no dé redondo", () => {
    const result = splitTotalPercent({ total: 100.01, balances: balances(33.34, 66.67), percent: 66.6667 });
    expect(Math.round((result.parts.materials + result.parts.labor) * 100) / 100).toBe(result.amount);
    expect(result.parts.materials).toBe(33.34);
  });

  it("el 100% factura todo el saldo", () => {
    expect(splitTotalPercent({ total: 20000000, balances: balances(6000000, 14000000), percent: 100 }).parts).toEqual({ materials: 6000000, labor: 14000000 });
  });

  it("si lo pedido supera el saldo, error con el máximo posible", () => {
    expect(() => splitTotalPercent({ total: 20000000, balances: balances(0, 4000000), percent: 50 })).toThrow(/supera el saldo del presupuesto \(máximo 20%\)/);
    try {
      splitTotalPercent({ total: 20000000, balances: balances(0, 4000000), percent: 50 });
    } catch (error) {
      expect(error.status).toBe(400);
    }
  });

  it("tolera un centavo de más sobre el saldo (redondeos)", () => {
    expect(() => splitTotalPercent({ total: 100, balances: balances(0, 49.99), percent: 50 })).not.toThrow();
  });

  it.each([
    ["sin porcentaje ni monto", {}],
    ["con un 0", { percent: 0 }],
  ])("rechaza %s", (_label, input) => {
    expect(() => splitTotalPercent({ total: 1000, balances: balances(500, 500), ...input })).toThrow(/porcentaje o el monto/);
  });

  it("rechaza si el presupuesto no tiene importe en esa moneda", () => {
    expect(() => splitTotalPercent({ total: 0, balances: balances(0, 0), percent: 50 })).toThrow(/no tiene importe/);
  });

  it("un saldo negativo cuenta como cero", () => {
    expect(splitTotalPercent({ total: 1000, balances: balances(-50, 1000), percent: 10 }).parts).toEqual({ materials: 0, labor: 100 });
  });
});
