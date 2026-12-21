"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Catálogo de tipos de actualización de precios (IPC INDEC, UOCRA, Otro, y los que se agreguen). Se referencia por `key`, no por id: el código ya decide
// cosas por la clave (`ipc_indec`). Nunca se borra, solo se desactiva. FLOWS.md §109.
module.exports = () => {
  class AdjustmentType extends Model {}
  AdjustmentType.init({
    key: { type: DataTypes.STRING(40), allowNull: false, unique: true },
    name: { type: DataTypes.STRING(80), allowNull: false },
    active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    is_system: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  }, {
    sequelize,
    modelName: "AdjustmentType",
    tableName: "AdjustmentTypes",
    timestamps: true,
    underscored: true,
  });
  return AdjustmentType;
};
