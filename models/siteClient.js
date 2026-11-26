"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Cliente de la sección "Clientes" de la landing (FLOWS.md §86). `logo_file` es el NOMBRE de un archivo de
// public/brands/<marca>/landing/ del frontend (se sirve por /brand/landing/<archivo>), no una subida.
module.exports = () => {
  class SiteClient extends Model {}
  SiteClient.init(
    {
      name: { type: DataTypes.STRING(100), allowNull: false },
      short_name: { type: DataTypes.STRING(8), allowNull: false, comment: "sigla del círculo cuando no hay logo" },
      logo_file: { type: DataTypes.STRING(80), allowNull: true },
      display_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    },
    {
      sequelize,
      modelName: "SiteClient",
      tableName: "SiteClients",
      timestamps: true,
      paranoid: true,
      underscored: true,
    }
  );
  return SiteClient;
};
