"use strict";
const { DataTypes } = require("sequelize");

/**
 * Precio general de los materiales de una OCA de horas hombre (PLAN_MATERIALES_OCA.md, FLOWS.md §99). Un solo precio para todos los materiales de la OCA (no por
 * ítem) con un margen que se carga como porcentaje o como monto. Va en la OCA y no en OcaMaterialItems: los ítems siguen siendo un registro tipo remito, sin precio.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn("Ocas", "materials_cost", { type: DataTypes.DECIMAL(12, 2), allowNull: true });
    await queryInterface.addColumn("Ocas", "materials_margin_type", { type: DataTypes.ENUM("percent", "amount"), allowNull: true });
    await queryInterface.addColumn("Ocas", "materials_margin_value", { type: DataTypes.DECIMAL(12, 2), allowNull: true });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("Ocas", "materials_margin_value");
    await queryInterface.removeColumn("Ocas", "materials_margin_type");
    await queryInterface.removeColumn("Ocas", "materials_cost");
  },
};
