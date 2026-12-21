"use strict";
const { DataTypes } = require("sequelize");

/**
 * Documentos de aprobación del presupuesto (FLOWS.md §114): el/los documento(s) firmado(s) por el cliente. Hasta acá era UNO solo (`Budgets.approved_document_url`) y solo se
 * podía subir al aprobar o, si no había ninguno, después; ahora son varios y se pueden sumar (y borrar) con el presupuesto aprobado.
 * Se copian a la tabla nueva los que ya existían (uno por presupuesto). La columna vieja `approved_document_url` NO se borra ni se vuelve a escribir: queda como histórico.
 */

// Los documentos firmados que ya estaban: uno por presupuesto, con el último tramo de la URL como nombre y quien aprobó (o creó el presupuesto) como quien lo subió.
// Aparte para poder probarlo (test/integration/budgets.approvalFiles.test.js).
const BACKFILL_SQL = "INSERT INTO BudgetApprovalFiles (budget_id, file_url, file_name, uploaded_by, created_at, updated_at) "
  + "SELECT id, approved_document_url, LEFT(SUBSTRING_INDEX(approved_document_url, '/', -1), 255), COALESCE(approved_by, created_by), COALESCE(approved_at, NOW()), NOW() "
  + "FROM Budgets WHERE approved_document_url IS NOT NULL AND approved_document_url <> ''";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  BACKFILL_SQL,

  async up(queryInterface, Sequelize) {
    await queryInterface.createTable("BudgetApprovalFiles", {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      budget_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: "Budgets", key: "id" }, onUpdate: "CASCADE", onDelete: "CASCADE" },
      file_url: { type: DataTypes.STRING(500), allowNull: false },
      file_key: { type: DataTypes.STRING(500) },
      file_name: { type: DataTypes.STRING(255) },
      mime_type: { type: DataTypes.STRING(120) },
      size_bytes: { type: DataTypes.INTEGER },
      uploaded_by: { type: DataTypes.INTEGER, allowNull: false, references: { model: "Users", key: "id" }, onUpdate: "CASCADE", onDelete: "RESTRICT" },
      created_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      updated_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      deleted_at: { type: DataTypes.DATE },
    });
    await queryInterface.addIndex("BudgetApprovalFiles", ["budget_id"]);

    await queryInterface.sequelize.query(BACKFILL_SQL);
  },

  async down(queryInterface) {
    await queryInterface.dropTable("BudgetApprovalFiles");
  },
};
