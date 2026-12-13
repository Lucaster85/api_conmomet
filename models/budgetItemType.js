"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

module.exports = () => {
  class BudgetItemType extends Model {
    static associate(models) {
      BudgetItemType.hasMany(models.BudgetLaborLine, { foreignKey: "budget_item_type_id", as: "laborLines" });
      BudgetItemType.hasMany(models.ProjectHourBudget, { foreignKey: "budget_item_type_id", as: "projectHourBudgets" });
    }
  }
  BudgetItemType.init({
    name: {
      type: DataTypes.STRING(100),
      allowNull: false,
    },
    unit_type: {
      type: DataTypes.ENUM("hours", "units", "days"),
      allowNull: false,
    },
    unit_label: {
      type: DataTypes.STRING(30),
      allowNull: false,
      defaultValue: "hs",
    },
    display_order: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    is_active: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true,
    },
    counts_in_project_total: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true,
      comment: "false = las horas de este rubro (presupuestadas y consumidas) tienen su propia barra pero NO suman al total de horas del proyecto (ej: horas de grúa).",
    },
  }, {
    sequelize,
    modelName: "BudgetItemType",
    tableName: "BudgetItemTypes",
    timestamps: true,
    paranoid: true,
    underscored: true,
  });
  return BudgetItemType;
};
