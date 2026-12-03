"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Ficha web de un cliente REAL del módulo Clientes en la sección "Clientes" de la landing (FLOWS.md §90 Etapa 6;
// antes era una lista cargada a mano, §86). Un cliente sin fila = oculto: la fila se crea la primera vez que se
// lo muestra, se le pone nombre para la web o se le sube logo. `is_active` es el switch "Visible" del ABM.
module.exports = () => {
  class SiteClient extends Model {
    static associate(models) {
      SiteClient.belongsTo(models.Client, { foreignKey: "client_id", as: "client" });
    }
  }
  SiteClient.init(
    {
      client_id: { type: DataTypes.INTEGER, allowNull: false, unique: true },
      // Vacío = se usa la razón social.
      display_name: { type: DataTypes.STRING(100), allowNull: true },
      // Referencia del bucket del sitio; nunca sale cruda en la API (se resuelve con publicImageUrl).
      logo_url: { type: DataTypes.STRING(255), allowNull: true },
      display_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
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
