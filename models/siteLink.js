"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Canal de contacto o enlace del pie de la landing (FLOWS.md §86). Se guarda `kind` + `value`, nunca un href:
// el frontend arma el enlace. `contact` alimenta la sección #contacto y la columna Contacto del pie; `quick`
// la columna de enlaces rápidos.
module.exports = () => {
  class SiteLink extends Model {}
  SiteLink.init(
    {
      group: { type: DataTypes.ENUM("contact", "quick"), allowNull: false },
      kind: { type: DataTypes.ENUM("whatsapp", "phone", "email", "address", "url", "internal"), allowNull: false },
      label: { type: DataTypes.STRING(120), allowNull: false },
      value: { type: DataTypes.STRING(255), allowNull: false },
      icon: { type: DataTypes.STRING(40), allowNull: false, comment: "clave de PUBLIC_ICONS del frontend" },
      display_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    },
    {
      sequelize,
      modelName: "SiteLink",
      tableName: "SiteLinks",
      timestamps: true,
      paranoid: true,
      underscored: true,
    }
  );
  return SiteLink;
};
