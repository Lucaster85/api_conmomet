"use strict";
const { DataTypes } = require("sequelize");

/**
 * Catálogo configurable de tipos de actualización de precios (PLAN_ANTICIPO_ACTUALIZACION.md etapa 1, FLOWS.md §109).
 * Siembra los tres que existían como ENUM, marcados `is_system`: el código decide cosas por su clave (`ipc_indec` es el índice por defecto de los ajustes y
 * el del IPC del INDEC), así que no se desactivan.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable("AdjustmentTypes", {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      key: { type: DataTypes.STRING(40), allowNull: false, unique: true },
      name: { type: DataTypes.STRING(80), allowNull: false },
      active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      is_system: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      created_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
      updated_at: { allowNull: false, type: DataTypes.DATE, defaultValue: Sequelize.literal("CURRENT_TIMESTAMP") },
    });

    const now = new Date();
    await queryInterface.bulkInsert("AdjustmentTypes", [
      { key: "ipc_indec", name: "IPC INDEC", active: true, is_system: true, sort_order: 1, created_at: now, updated_at: now },
      { key: "uocra", name: "UOCRA", active: true, is_system: true, sort_order: 2, created_at: now, updated_at: now },
      { key: "other", name: "Otro", active: true, is_system: true, sort_order: 3, created_at: now, updated_at: now },
    ]);
  },

  async down(queryInterface) {
    await queryInterface.dropTable("AdjustmentTypes");
  },
};
