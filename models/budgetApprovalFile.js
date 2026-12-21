"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Documento firmado por el cliente al aprobar un presupuesto (FLOWS.md §114). Puede haber varios, y se suman con el presupuesto ya aprobado.
// No confundir con BudgetAttachment (el documento del presupuesto armado por fuera, con precios) ni con BudgetBillingFile (documentos de Facturación).
module.exports = () => {
  class BudgetApprovalFile extends Model {
    static associate(models) {
      BudgetApprovalFile.belongsTo(models.Budget, { foreignKey: "budget_id", as: "budget" });
      BudgetApprovalFile.belongsTo(models.User, { foreignKey: "uploaded_by", as: "uploader" });
    }
  }
  BudgetApprovalFile.init({
    budget_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: "Budgets", key: "id" } },
    file_url: { type: DataTypes.STRING(500), allowNull: false },
    file_key: { type: DataTypes.STRING(500) },
    file_name: { type: DataTypes.STRING(255) },
    mime_type: { type: DataTypes.STRING(120) },
    size_bytes: { type: DataTypes.INTEGER },
    uploaded_by: { type: DataTypes.INTEGER, allowNull: false, references: { model: "Users", key: "id" } },
  }, {
    sequelize,
    modelName: "BudgetApprovalFile",
    tableName: "BudgetApprovalFiles",
    timestamps: true,
    paranoid: true,
    underscored: true,
  });
  return BudgetApprovalFile;
};
