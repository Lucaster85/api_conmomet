"use strict";
const { DataTypes } = require("sequelize");

/**
 * Bitácora de asignaciones de un adicional (ver FLOWS.md §88): asignado / reasignado / finalizado
 * (avisado a gerencia). Mismo patrón que QuoteRequestStatusLogs (§27g): append-only, sin paranoid,
 * `event` explícito porque la UI y el texto del push lo necesitan.
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable("AdditionalAssignmentLogs", {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      project_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: "Projects", key: "id" }, onUpdate: "CASCADE", onDelete: "CASCADE" },
      event: { type: DataTypes.ENUM("assigned", "reassigned", "finished"), allowNull: false },
      comment: { type: DataTypes.TEXT, allowNull: true },
      changed_by: { type: DataTypes.INTEGER, allowNull: false, references: { model: "Users", key: "id" } },
      changed_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      created_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      updated_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
    });
    await queryInterface.addIndex("AdditionalAssignmentLogs", ["project_id"]);
  },
  async down(queryInterface) {
    await queryInterface.dropTable("AdditionalAssignmentLogs");
  },
};
