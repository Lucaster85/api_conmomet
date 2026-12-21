"use strict";
const { DataTypes } = require("sequelize");

/**
 * Anticipo (%) que fija la OC del cliente (PLAN_ANTICIPO_ACTUALIZACION.md etapa 3, FLOWS.md §111). NULL = la OC no lo dice; 0 = sin anticipo.
 * Se coteja contra lo que propuso el presupuesto (`Budgets.advance_percent`, §110); es solo informativo.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn("ClientPurchaseOrders", "advance_percent", { type: DataTypes.DECIMAL(5, 2), allowNull: true });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("ClientPurchaseOrders", "advance_percent");
  },
};
