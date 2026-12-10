"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Documento externo vinculado a un presupuesto (Word/Excel/PDF armado fuera de la app). FLOWS.md §97.
// No confundir con BudgetBillingFile, que son documentos de Facturación.
module.exports = () => {
  class BudgetAttachment extends Model {
    static associate(models) {
      BudgetAttachment.belongsTo(models.Budget, { foreignKey: "budget_id", as: "budget" });
      BudgetAttachment.belongsTo(models.User, { foreignKey: "uploaded_by", as: "uploader" });
    }
  }
  BudgetAttachment.init({
    budget_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: { model: "Budgets", key: "id" },
    },
    file_url: {
      type: DataTypes.STRING(500),
      allowNull: false,
    },
    file_key: {
      type: DataTypes.STRING(500),
    },
    file_name: {
      type: DataTypes.STRING(255),
    },
    mime_type: {
      type: DataTypes.STRING(120),
    },
    size_bytes: {
      type: DataTypes.INTEGER,
    },
    uploaded_by: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: { model: "Users", key: "id" },
    },
  }, {
    sequelize,
    modelName: "BudgetAttachment",
    tableName: "BudgetAttachments",
    timestamps: true,
    paranoid: true,
    underscored: true,
  });
  return BudgetAttachment;
};
