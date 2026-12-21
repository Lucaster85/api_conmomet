"use strict";
// Cotejo "Propuesto en el presupuesto vs. OC del cliente" (PLAN_ANTICIPO_ACTUALIZACION.md etapa 3, FLOWS.md §111). Función pura.
const { compareCommercialTerms } = require("../../services/billingDocsService");

const budget = (overrides = {}) => ({ advance_percent: null, allows_adjustment: null, adjustment_type: null, adjustment_type_name: null, ...overrides });
const order = (overrides = {}) => ({ advance_percent: null, allows_adjustment: false, adjustment_type: "ipc_indec", ...overrides });

describe("compareCommercialTerms: anticipo", () => {
  it("coincide si los dos dicen lo mismo a 2 decimales", () => {
    expect(compareCommercialTerms(budget({ advance_percent: "40.00" }), order({ advance_percent: 40 })).advance).toEqual({ proposed: 40, ordered: 40, status: "match" });
    expect(compareCommercialTerms(budget({ advance_percent: 33.333 }), order({ advance_percent: 33.33 })).advance.status).toBe("match");
  });

  it("difiere si el número es otro", () => {
    expect(compareCommercialTerms(budget({ advance_percent: 40 }), order({ advance_percent: 30 })).advance).toEqual({ proposed: 40, ordered: 30, status: "differs" });
  });

  it("0 es un valor ('sin anticipo'): contra 40 difiere, contra 0 coincide", () => {
    expect(compareCommercialTerms(budget({ advance_percent: 0 }), order({ advance_percent: 40 })).advance.status).toBe("differs");
    expect(compareCommercialTerms(budget({ advance_percent: 0 }), order({ advance_percent: 0 })).advance.status).toBe("match");
  });

  it("la OC no lo indica: se propuso pero la OC no dice nada", () => {
    expect(compareCommercialTerms(budget({ advance_percent: 40 }), order()).advance).toEqual({ proposed: 40, ordered: null, status: "not_in_order" });
  });

  it("no propuesto: el presupuesto no lo definió, aunque la OC lo traiga", () => {
    expect(compareCommercialTerms(budget(), order({ advance_percent: 30 })).advance).toEqual({ proposed: null, ordered: 30, status: "not_proposed" });
    expect(compareCommercialTerms(budget(), order()).advance.status).toBe("not_proposed");
  });
});

describe("compareCommercialTerms: actualización", () => {
  it("coincide si los dos dicen 'sin actualización'", () => {
    const result = compareCommercialTerms(budget({ allows_adjustment: false }), order({ allows_adjustment: false })).adjustment;
    expect(result.status).toBe("match");
    expect(result.proposed).toEqual({ allows: false, type: null, type_name: null });
    expect(result.ordered).toEqual({ allows: false, type: null, type_name: null });
  });

  it("coincide si los dos actualizan con el mismo tipo, aunque el detalle de texto sea distinto", () => {
    const result = compareCommercialTerms(
      budget({ allows_adjustment: true, adjustment_type: "uocra", adjustment_type_name: "UOCRA", adjustment_notes: "cada 3 meses" }),
      order({ allows_adjustment: true, adjustment_type: "uocra", adjustment_notes: "trimestral" }),
    ).adjustment;
    expect(result.status).toBe("match");
    expect(result.proposed).toMatchObject({ allows: true, type: "uocra", type_name: "UOCRA" });
  });

  it("difiere si actualizan con tipos distintos", () => {
    expect(compareCommercialTerms(budget({ allows_adjustment: true, adjustment_type: "ipc_indec" }), order({ allows_adjustment: true, adjustment_type: "uocra" })).adjustment.status).toBe("differs");
  });

  it("difiere si uno actualiza y el otro no (en los dos sentidos)", () => {
    expect(compareCommercialTerms(budget({ allows_adjustment: true, adjustment_type: "ipc_indec" }), order({ allows_adjustment: false })).adjustment.status).toBe("differs");
    expect(compareCommercialTerms(budget({ allows_adjustment: false }), order({ allows_adjustment: true, adjustment_type: "ipc_indec" })).adjustment.status).toBe("differs");
  });

  it("no propuesta: el presupuesto no definió la actualización", () => {
    const result = compareCommercialTerms(budget(), order({ allows_adjustment: true, adjustment_type: "uocra" })).adjustment;
    expect(result.status).toBe("not_proposed");
    expect(result.proposed).toBeNull();
  });

  it("toma el nombre del tipo del include `adjustmentType` (instancia de Sequelize o plano)", () => {
    const result = compareCommercialTerms(
      budget({ allows_adjustment: true, adjustment_type: "dolar", adjustmentType: { key: "dolar", name: "Dólar" } }),
      order({ allows_adjustment: true, adjustment_type: "dolar", adjustmentType: { key: "dolar", name: "Dólar" } }),
    ).adjustment;
    expect(result.proposed.type_name).toBe("Dólar");
    expect(result.ordered.type_name).toBe("Dólar");
  });
});
