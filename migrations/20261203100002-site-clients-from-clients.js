"use strict";
const { DataTypes } = require("sequelize");

// SiteClients deja de ser una lista cargada a mano y pasa a ser la "ficha web" de un cliente REAL del módulo Clientes
// (FLOWS.md §90, Etapa 6). DESTRUCTIVA: borra las filas cargadas a mano (no tienen cliente asociado) y las columnas
// name / short_name / logo_file. La fila se crea cuando hace falta (al prender el switch, ponerle nombre o subirle
// logo), así que todos los clientes arrancan ocultos sin sembrar nada.
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.bulkDelete("SiteClients", {}, { transaction });
      await queryInterface.removeColumn("SiteClients", "name", { transaction });
      await queryInterface.removeColumn("SiteClients", "short_name", { transaction });
      await queryInterface.removeColumn("SiteClients", "logo_file", { transaction });
      await queryInterface.addColumn(
        "SiteClients",
        "client_id",
        {
          type: DataTypes.INTEGER,
          allowNull: false,
          after: "id",
          references: { model: "Clients", key: "id" },
          onUpdate: "CASCADE",
          onDelete: "CASCADE",
        },
        { transaction }
      );
      await queryInterface.addIndex("SiteClients", ["client_id"], {
        unique: true,
        name: "site_clients_client_id_unique",
        transaction,
      });
      await queryInterface.addColumn(
        "SiteClients",
        "display_name",
        { type: DataTypes.STRING(100), allowNull: true, after: "client_id" },
        { transaction }
      );
      await queryInterface.addColumn(
        "SiteClients",
        "logo_url",
        { type: DataTypes.STRING(255), allowNull: true, after: "display_name" },
        { transaction }
      );
      await queryInterface.changeColumn(
        "SiteClients",
        "is_active",
        { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        { transaction }
      );
    });
  },

  // Vuelve a la lista manual, vacía: las fichas web de los clientes reales no tienen cómo convertirse en filas manuales.
  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.bulkDelete("SiteClients", {}, { transaction });
      await queryInterface.removeIndex("SiteClients", "site_clients_client_id_unique", { transaction });
      await queryInterface.removeColumn("SiteClients", "client_id", { transaction });
      await queryInterface.removeColumn("SiteClients", "display_name", { transaction });
      await queryInterface.removeColumn("SiteClients", "logo_url", { transaction });
      await queryInterface.addColumn("SiteClients", "name", { type: DataTypes.STRING(100), allowNull: false, after: "id" }, { transaction });
      await queryInterface.addColumn("SiteClients", "short_name", { type: DataTypes.STRING(8), allowNull: false, after: "name" }, { transaction });
      await queryInterface.addColumn("SiteClients", "logo_file", { type: DataTypes.STRING(80), allowNull: true, after: "short_name" }, { transaction });
      await queryInterface.changeColumn(
        "SiteClients",
        "is_active",
        { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        { transaction }
      );
    });
  },
};
