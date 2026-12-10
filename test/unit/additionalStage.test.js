"use strict";
// Etapa de un adicional para las pestañas del listado (FLOWS.md §96).
const { additionalStage } = require("../../services/additionalBudgetService");

describe("additionalStage", () => {
  it.each(["draft", "active", "paused"])("en curso (%s) es 'active', tenga el presupuesto que tenga", (status) => {
    for (const budget of [undefined, "draft", "sent", "approved", "rejected"]) {
      expect(additionalStage(status, budget)).toBe("active");
    }
  });

  it.each([
    ["draft", "to_budget"],
    ["rejected", "to_budget"],
    [undefined, "to_budget"],
    ["sent", "sent"],
    ["approved", "approved"],
  ])("completado con presupuesto %s es '%s'", (budget, stage) => {
    expect(additionalStage("completed", budget)).toBe(stage);
  });

  it("cancelado es 'cancelled', aunque el presupuesto esté aprobado", () => {
    expect(additionalStage("cancelled", "approved")).toBe("cancelled");
  });
});
