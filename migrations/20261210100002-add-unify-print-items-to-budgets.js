"use strict";
const { DataTypes } = require("sequelize");

// Opción de presentación: mostrar toda la mano de obra y todos los materiales en un ítem cada uno al
// imprimir o exportar. FLOWS.md §97.
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn("Budgets", "unify_print_items", { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false });
  },
  async down(queryInterface) {
    await queryInterface.removeColumn("Budgets", "unify_print_items");
  },
};
