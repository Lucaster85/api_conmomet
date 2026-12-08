"use strict";
const { DataTypes } = require("sequelize");

// Interés por postergación en préstamos de cuota fija (PLAN_CUOTAS_FLEXIBLES_PRESTAMOS.md, etapa 2).
// Aditiva: los registros existentes (préstamos a discreción) quedan `remaining_balance` / `active`.
const COLUMNS = {
  base_type: {
    type: DataTypes.ENUM("remaining_balance", "deferred_balance", "fixed_amount"),
    allowNull: false,
    defaultValue: "remaining_balance",
  },
  status: { type: DataTypes.ENUM("active", "cancelled"), allowNull: false, defaultValue: "active" },
  cancelled_by: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: { model: "Users", key: "id" },
    onUpdate: "CASCADE",
    onDelete: "SET NULL",
  },
  cancelled_at: { type: DataTypes.DATE, allowNull: true },
  cancellation_reason: { type: DataTypes.TEXT, allowNull: true },
};

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    for (const [name, definition] of Object.entries(COLUMNS)) {
      await queryInterface.addColumn("LoanInterestApplications", name, definition);
    }
    // NULL en un interés de monto fijo.
    await queryInterface.changeColumn("LoanInterestApplications", "rate_percent_used", {
      type: DataTypes.DECIMAL(5, 2),
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query("UPDATE LoanInterestApplications SET rate_percent_used = 0 WHERE rate_percent_used IS NULL");
    await queryInterface.changeColumn("LoanInterestApplications", "rate_percent_used", {
      type: DataTypes.DECIMAL(5, 2),
      allowNull: false,
    });
    for (const name of Object.keys(COLUMNS).reverse()) {
      await queryInterface.removeColumn("LoanInterestApplications", name);
    }
  },
};
