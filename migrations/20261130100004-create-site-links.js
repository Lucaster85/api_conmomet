"use strict";
const { DataTypes } = require("sequelize");

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable("SiteLinks", {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      group: { type: DataTypes.ENUM("contact", "quick"), allowNull: false },
      kind: { type: DataTypes.ENUM("whatsapp", "phone", "email", "address", "url", "internal"), allowNull: false },
      label: { type: DataTypes.STRING(120), allowNull: false },
      value: { type: DataTypes.STRING(255), allowNull: false },
      icon: { type: DataTypes.STRING(40), allowNull: false },
      display_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      created_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      updated_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      deleted_at: { type: DataTypes.DATE },
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable("SiteLinks");
    // MySQL crea los ENUM con la tabla; en otros motores habría que dropearlos aparte.
  },
};
