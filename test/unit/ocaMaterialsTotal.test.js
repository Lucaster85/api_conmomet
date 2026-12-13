"use strict";
// Total de materiales de una OCA: precio general + margen en % o en monto (helpers/ocaMaterialsTotal.js, FLOWS.md §99).
const { computeOcaMaterialsTotal } = require("../../helpers/ocaMaterialsTotal");

const oca = (over = {}) => ({ materialItems: [{ id: 1 }], materials_cost: "100000.00", materials_margin_type: "percent", materials_margin_value: "20.00", ...over });

describe("computeOcaMaterialsTotal", () => {
  it("margen en porcentaje: precio x (1 + %/100)", () => {
    expect(computeOcaMaterialsTotal(oca())).toEqual({ hasMaterials: true, priced: true, cost: 100000, margin: 20000, total: 120000 });
  });

  it("margen en monto: se suma tal cual", () => {
    expect(computeOcaMaterialsTotal(oca({ materials_margin_type: "amount", materials_margin_value: "35000.50" }))).toMatchObject({ margin: 35000.5, total: 135000.5 });
  });

  it("margen cero (o sin cargar) deja el precio como está", () => {
    expect(computeOcaMaterialsTotal(oca({ materials_margin_value: "0.00" }))).toMatchObject({ margin: 0, total: 100000 });
    expect(computeOcaMaterialsTotal(oca({ materials_margin_type: null, materials_margin_value: null }))).toMatchObject({ margin: 0, total: 100000 });
  });

  it("redondea a 2 decimales", () => {
    expect(computeOcaMaterialsTotal(oca({ materials_cost: "100.00", materials_margin_value: "33.333" }))).toMatchObject({ margin: 33.33, total: 133.33 });
  });

  it("sin materiales cargados el total es 0, aunque haya un precio guardado", () => {
    expect(computeOcaMaterialsTotal(oca({ materialItems: [] }))).toEqual({ hasMaterials: false, priced: true, cost: 0, margin: 0, total: 0 });
    expect(computeOcaMaterialsTotal({ materials_cost: "500.00" }).total).toBe(0);
  });

  it("con materiales y sin precio no está cargado y suma 0", () => {
    expect(computeOcaMaterialsTotal(oca({ materials_cost: null }))).toMatchObject({ hasMaterials: true, priced: false, total: 0 });
    expect(computeOcaMaterialsTotal(oca({ materials_cost: "0.00" })).priced).toBe(false);
  });
});
