"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Servicio de la sección "Servicios" de la landing (FLOWS.md §86). Si la tabla está vacía manda el
// manifiesto de la marca; con al menos una fila activa o no, la lista de la base reemplaza a la del archivo.
module.exports = () => {
  class SiteService extends Model {}
  SiteService.init(
    {
      title: { type: DataTypes.STRING(150), allowNull: false },
      text: { type: DataTypes.TEXT, allowNull: true },
      bullets: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
      icon: { type: DataTypes.STRING(40), allowNull: false, comment: "clave de PUBLIC_ICONS del frontend" },
      // Imagen de fondo de la tarjeta (FLOWS.md §90 Etapa 5): referencia del bucket del sitio. Nunca sale cruda en
      // la API: se resuelve con publicImageUrl.
      image_url: { type: DataTypes.STRING(255), allowNull: true },
      display_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    },
    {
      sequelize,
      modelName: "SiteService",
      tableName: "SiteServices",
      timestamps: true,
      paranoid: true,
      underscored: true,
    }
  );
  return SiteService;
};
