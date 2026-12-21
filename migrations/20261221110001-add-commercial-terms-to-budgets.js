"use strict";
const { DataTypes } = require("sequelize");

/**
 * Condiciones comerciales PROPUESTAS en el presupuesto (PLAN_ANTICIPO_ACTUALIZACION.md etapa 2, FLOWS.md §110): % de anticipo y modo de actualización.
 * No son definitivas: las fija la OC del cliente (etapa 3). Sin backfill: los presupuestos existentes quedan "No definido" (NULL).
 * - advance_percent: NULL = no definido, 0 = sin anticipo.
 * - allows_adjustment: NULL = no definido, false = sin actualización, true = con actualización (mismo nombre y sentido que en la OC).
 * - adjustment_type: clave de AdjustmentTypes (obligatoria si allows_adjustment). FK RESTRICT.
 */

const FK = "budgets_adjustment_type_fk";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn("Budgets", "advance_percent", { type: DataTypes.DECIMAL(5, 2), allowNull: true });
    await queryInterface.addColumn("Budgets", "allows_adjustment", { type: DataTypes.BOOLEAN, allowNull: true });
    await queryInterface.addColumn("Budgets", "adjustment_type", { type: DataTypes.STRING(40), allowNull: true });
    await queryInterface.addColumn("Budgets", "adjustment_notes", { type: DataTypes.TEXT, allowNull: true });
    await queryInterface.sequelize.query(`ALTER TABLE Budgets ADD CONSTRAINT ${FK} FOREIGN KEY (adjustment_type) REFERENCES AdjustmentTypes (\`key\`) ON UPDATE CASCADE ON DELETE RESTRICT`);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE Budgets DROP FOREIGN KEY ${FK}`);
    await queryInterface.removeColumn("Budgets", "adjustment_notes");
    await queryInterface.removeColumn("Budgets", "adjustment_type");
    await queryInterface.removeColumn("Budgets", "allows_adjustment");
    await queryInterface.removeColumn("Budgets", "advance_percent");
  },
};
