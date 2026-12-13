"use strict";
const { DataTypes } = require("sequelize");

/**
 * Rubros que no suman al total de horas del proyecto (FLOWS.md §101). Para el sistema una hora es una hora sin importar su tipo; lo que se configura en el rubro es si
 * cuenta o no en el TOTAL de horas del proyecto (por ejemplo las horas de grúa). Un rubro que no cuenta sigue teniendo su propia barra (presupuestado vs consumido), pero
 * ni lo consumido ni lo presupuestado de ese rubro entran en el total propio, en el consolidado ni en el avance que usa Facturación. Todos los rubros existentes siguen
 * contando (default true): nada cambia hasta que se tilde en cada rubro.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn("BudgetItemTypes", "counts_in_project_total", { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("BudgetItemTypes", "counts_in_project_total");
  },
};
