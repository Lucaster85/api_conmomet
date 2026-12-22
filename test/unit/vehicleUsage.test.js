"use strict";
// Horas de uso de un vehículo en un día (FLOWS.md §118): los horarios que se pisan se cuentan una sola vez.
const { mergedHours } = require("../../services/vehicleUsageService");

const range = (check_in, check_out) => ({ check_in, check_out });

describe("mergedHours", () => {
  it("cuenta una sola vez a dos empleados con el mismo horario", () => {
    expect(mergedHours([range("07:00:00", "16:00:00"), range("07:00:00", "16:00:00")])).toBe(9);
  });

  it("une los horarios que se pisan en parte, sin importar el orden", () => {
    expect(mergedHours([range("13:00:00", "16:00:00"), range("10:00:00", "15:00:00")])).toBe(6);
  });

  it("no suma un horario contenido dentro de otro", () => {
    expect(mergedHours([range("08:00:00", "17:00:00"), range("10:00:00", "12:00:00"), range("16:00:00", "18:00:00")])).toBe(10);
  });

  it("suma los horarios contiguos y los separados, sin contar el hueco", () => {
    expect(mergedHours([range("08:00:00", "10:00:00"), range("10:00:00", "12:30:00")])).toBe(4.5);
    expect(mergedHours([range("08:00:00", "10:00:00"), range("14:00:00", "15:30:00")])).toBe(3.5);
  });

  it("sin registros da cero", () => {
    expect(mergedHours([])).toBe(0);
  });
});
