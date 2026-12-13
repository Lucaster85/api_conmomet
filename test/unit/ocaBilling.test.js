"use strict";
// Importe y requisitos para facturar una OCA (services/ocaBillingService.js, FLOWS.md §74). Misma regla que el presupuesto de la pantalla de OCAs.
const { computeOcaNet, billingProblems, summarizeHours } = require("../../services/ocaBillingService");

const line = (over = {}) => ({ regular_hours: 8, overtime_50_hours: 0, overtime_100_hours: 0, vehicle_id: null, hourly_rate: null, ...over });
const manHours = (over = {}) => ({ type: "man_hours", status: "aprobado", requires_budget: false, budget_status: null, hourly_rate: "10000.00", lines: [line()], ...over });

describe("computeOcaNet", () => {
  it("horas hombre: simples + 1,5 x al 50% + 2 x al 100%, por el valor hora de la OCA", () => {
    // regular_hours es el TOTAL trabajado y los recargos están adentro: 10 hs con 2 al 50% son 8 simples + 2; 9 hs con 1 al 100% son 8 simples + 1.
    const oca = manHours({ lines: [line({ regular_hours: "10.00", overtime_50_hours: "2.00" }), line({ regular_hours: 9, overtime_100_hours: 1 })] });
    // simples 16, 50% 2, 100% 1  =>  16*10000 + 2*15000 + 1*20000
    expect(computeOcaNet(oca)).toEqual({ net: 210000, priced: true });
  });

  it("horas hombre: las horas con recargo no se cuentan dos veces (7 hs con 1 al 50% = 6 simples + 1 al 50%)", () => {
    const oca = manHours({ lines: [line({ regular_hours: 7, overtime_50_hours: 1 })] });
    expect(computeOcaNet(oca).net).toBe(6 * 10000 + 1 * 15000);
  });

  it("horas hombre sin valor hora no tiene precio", () => {
    expect(computeOcaNet(manHours({ hourly_rate: null }))).toEqual({ net: 0, priced: false });
    expect(computeOcaNet(manHours({ hourly_rate: "0.00" })).priced).toBe(false);
  });

  it("grúa: horas trabajadas de cada vehículo por el valor hora de ese vehículo (los recargos están dentro de esas horas, no se suman)", () => {
    const oca = {
      type: "crane_hours", hourly_rate: null,
      lines: [
        line({ vehicle_id: 1, regular_hours: 8, overtime_50_hours: 2, hourly_rate: "50000.00" }),
        line({ vehicle_id: 2, regular_hours: 4, hourly_rate: "80000.00" }),
        line({ vehicle_id: null, regular_hours: 99 }), // sin vehículo: no cuenta
      ],
    };
    expect(computeOcaNet(oca)).toEqual({ net: 8 * 50000 + 4 * 80000, priced: true });
  });

  it("grúa: si algún vehículo no tiene valor hora, o no hay vehículos, no tiene precio", () => {
    expect(computeOcaNet({ type: "crane_hours", lines: [line({ vehicle_id: 1, hourly_rate: "50000" }), line({ vehicle_id: 2 })] }).priced).toBe(false);
    expect(computeOcaNet({ type: "crane_hours", lines: [line()] }).priced).toBe(false);
  });

  it("redondea a centavos", () => {
    expect(computeOcaNet(manHours({ hourly_rate: "3333.33", lines: [line({ regular_hours: 1.5 })] })).net).toBe(5000);
  });
});

describe("OCA con materiales (FLOWS.md §99)", () => {
  const withMaterials = (over = {}) => manHours({ materialItems: [{ id: 1 }], materials_cost: "50000.00", materials_margin_type: "percent", materials_margin_value: "10.00", ...over });

  it("suma el total de materiales con margen al importe de las horas", () => {
    // 8 hs x 10000 = 80000 + (50000 + 10%) = 55000
    expect(computeOcaNet(withMaterials())).toEqual({ net: 135000, priced: true });
    expect(computeOcaNet(withMaterials({ materials_margin_type: "amount", materials_margin_value: "7500" })).net).toBe(137500);
  });

  it("con materiales y sin precio de materiales no tiene precio, y el motivo lo dice", () => {
    expect(computeOcaNet(withMaterials({ materials_cost: null }))).toEqual({ net: 0, priced: false });
    expect(billingProblems(withMaterials({ materials_cost: null })).join()).toMatch(/precio de los materiales/);
  });

  it("un precio guardado sin materiales cargados no suma", () => {
    expect(computeOcaNet(manHours({ materialItems: [], materials_cost: "50000.00", materials_margin_type: "percent", materials_margin_value: "10" })).net).toBe(80000);
  });

  it("la grúa no suma materiales", () => {
    const oca = { type: "crane_hours", materialItems: [{ id: 1 }], materials_cost: "99999", lines: [line({ vehicle_id: 1, regular_hours: 2, hourly_rate: "1000" })] };
    expect(computeOcaNet(oca)).toEqual({ net: 2000, priced: true });
  });

  it("completo y aprobado se puede facturar", () => {
    expect(billingProblems(withMaterials())).toEqual([]);
  });
});

describe("summarizeHours", () => {
  it("suma las horas por tipo y el total", () => {
    // Dos líneas de 8 hs trabajadas: una con 1,5 al 50% y otra con 2 al 100%. Simples = 6,5 + 6; el total son las 16 hs trabajadas (no 19,5).
    expect(summarizeHours(manHours({ lines: [line({ overtime_50_hours: 1.5 }), line({ overtime_100_hours: 2 })] }))).toEqual({ regular: 12.5, ot50: 1.5, ot100: 2, total: 16 });
  });
});

describe("billingProblems", () => {
  it("una OCA aprobada y con precio se puede facturar", () => {
    expect(billingProblems(manHours())).toEqual([]);
  });

  it("tiene que estar aprobada", () => {
    for (const status of ["pendiente", "presentado", "rechazado", "anulado"]) {
      expect(billingProblems(manHours({ status })).join()).toMatch(/no está aprobada/);
    }
  });

  it("si pidió presupuesto, el presupuesto también tiene que estar aprobado", () => {
    expect(billingProblems(manHours({ requires_budget: true, budget_status: "presentado" })).join()).toMatch(/presupuesto/);
    expect(billingProblems(manHours({ requires_budget: true, budget_status: "aprobado" }))).toEqual([]);
  });

  it("necesita valor hora y horas", () => {
    expect(billingProblems(manHours({ hourly_rate: null })).join()).toMatch(/valor hora/);
    expect(billingProblems(manHours({ lines: [] })).join()).toMatch(/no tiene horas/);
  });
});
