"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

module.exports = () => {
  class Oca extends Model {
    static associate(models) {
      Oca.belongsTo(models.Client, { foreignKey: "client_id", as: "client" });
      Oca.belongsTo(models.ClientSupervisor, { foreignKey: "supervisor_id", as: "supervisor" });
      Oca.belongsTo(models.Project, { foreignKey: "project_id", as: "project" });
      Oca.belongsTo(models.Oca, { foreignKey: "source_oca_id", as: "sourceOca" });
      Oca.hasMany(models.Oca, { foreignKey: "source_oca_id", as: "correctedOcas" });
      Oca.belongsTo(models.User, { foreignKey: "approved_by", as: "approvedByUser" });
      Oca.belongsTo(models.User, { foreignKey: "rejected_by", as: "rejectedByUser" });
      Oca.belongsTo(models.User, { foreignKey: "budget_approved_by", as: "budgetApprovedByUser" });
      Oca.belongsTo(models.ClientSupervisor, { foreignKey: "budget_approved_by_supervisor_id", as: "budgetApprovedBySupervisor" });
      Oca.hasMany(models.OcaLine, { foreignKey: "oca_id", as: "lines" });
      Oca.hasMany(models.OcaStatusLog, { foreignKey: "oca_id", as: "logs" });
      Oca.hasMany(models.TimeEntry, { foreignKey: "oca_id", as: "timeEntries" });
      Oca.hasMany(models.OcaMaterialItem, { foreignKey: "oca_id", as: "materialItems" });
    }
  }
  Oca.init(
    {
      number: {
        type: DataTypes.STRING(50),
        allowNull: false,
        unique: true,
      },
      type: {
        type: DataTypes.ENUM("man_hours", "crane_hours"),
        allowNull: false,
      },
      date: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      client_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: { model: "Clients", key: "id" },
      },
      supervisor_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: "ClientSupervisors", key: "id" },
      },
      project_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: "Projects", key: "id" },
      },
      status: {
        type: DataTypes.ENUM("pendiente", "presentado", "aprobado", "rechazado", "anulado"),
        defaultValue: "pendiente",
        allowNull: false,
      },
      source_oca_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: "Ocas", key: "id" },
      },
      approved_img_url: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      approved_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      approved_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: "Users", key: "id" },
      },
      rejected_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      rejected_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: "Users", key: "id" },
      },
      rejection_reason: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      notes: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      hourly_rate: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
        comment: "Valor de referencia de la hora congelado para esta OCA — no se recalcula si después cambia OcaClientRate.",
      },
      requires_budget: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: "Opt-in, se marca al aprobar (o después): si esta OCA necesita presentarle un presupuesto a administración del cliente.",
      },
      budget_status: {
        type: DataTypes.ENUM("pendiente", "presentado", "aprobado"),
        allowNull: true,
        comment: "null = sin precio cargado todavía. Un rechazo de presupuesto rechaza toda la OCA (status='rechazado') en vez de tener un valor 'rechazado' acá.",
      },
      budget_approved_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      budget_approved_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: "Users", key: "id" },
      },
      materials_cost: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
        comment: "Precio general de los materiales de la OCA (horas hombre), cargado a mano. No es por ítem: OcaMaterialItem sigue sin precio.",
      },
      materials_margin_type: {
        type: DataTypes.ENUM("percent", "amount"),
        allowNull: true,
        comment: "Cómo se cargó el margen de los materiales: porcentaje sobre el precio o monto directo.",
      },
      materials_margin_value: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
        comment: "El % o el monto del margen de los materiales, según materials_margin_type.",
      },
      budget_approved_by_supervisor_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: "ClientSupervisors", key: "id" },
        comment: "Contacto de administración del cliente (externo) que aprobó el presupuesto — mismo criterio que Budget.approved_by_supervisor_id.",
      },
    },
    {
      sequelize,
      modelName: "Oca",
      tableName: "Ocas",
      timestamps: true,
      paranoid: true,
      underscored: true,
    }
  );
  return Oca;
};
