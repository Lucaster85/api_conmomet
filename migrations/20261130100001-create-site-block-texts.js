"use strict";
const { DataTypes } = require("sequelize");

// Landing por cliente (FLOWS.md §86). Crea la tabla VACÍA: el contenido por defecto vive en el landing.json de
// la marca, así que no hay nada que sembrar.
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable("SiteBlockTexts", {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      block_type: { type: DataTypes.STRING(40), allowNull: false, unique: true },
      content: { type: DataTypes.JSON, allowNull: false },
      is_visible: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      created_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      updated_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable("SiteBlockTexts");
  },
};
