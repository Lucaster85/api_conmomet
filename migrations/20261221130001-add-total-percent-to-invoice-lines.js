"use strict";
const { DataTypes } = require("sequelize");

/**
 * "Facturar un % del total del presupuesto" (PLAN_ANTICIPO_ACTUALIZACION.md etapa 4, FLOWS.md §112). `InvoiceLines.total_percent` marca las líneas que salieron de esa opción y
 * guarda el %: lo usa el texto de la factura ("Se factura el 50% del total del presupuesto — materiales") y el chip del registro. NULL en el resto (facturar por concepto no cambia).
 * `percent` sigue siendo el % de SU concepto. Las líneas de una nota de crédito no lo heredan.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn("InvoiceLines", "total_percent", { type: DataTypes.DECIMAL(7, 4), allowNull: true });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("InvoiceLines", "total_percent");
  },
};
