"use strict";
const { DataTypes } = require("sequelize");

// Imagen de fondo de las tarjetas de servicios de la landing (FLOWS.md §90, Etapa 5). Guarda la referencia del
// bucket público del sitio (o del privado, si el ambiente todavía no lo tiene). Null = tarjeta sin imagen.
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn("SiteServices", "image_url", {
      type: DataTypes.STRING(255),
      allowNull: true,
      after: "icon",
    });
  },
  async down(queryInterface) {
    await queryInterface.removeColumn("SiteServices", "image_url");
  },
};
