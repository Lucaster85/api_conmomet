"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Bitácora append-only de las asignaciones de un adicional (ver FLOWS.md §88): asignado, reasignado y
// finalizado (avisado a gerencia, §50). Mismo patrón que QuoteRequestStatusLog: `event` explícito y
// destinatarios propios de cada evento (no se mueven cuando el adicional cambia de manos).
module.exports = () => {
  class AdditionalAssignmentLog extends Model {
    static associate(models) {
      AdditionalAssignmentLog.belongsTo(models.Project, { foreignKey: "project_id", as: "project" });
      AdditionalAssignmentLog.belongsTo(models.User, { foreignKey: "changed_by", as: "changedByUser" });
      AdditionalAssignmentLog.belongsToMany(models.User, {
        through: "additional_assignment_log_recipient",
        as: "recipients",
        foreignKey: "log_id",
      });
    }
  }
  AdditionalAssignmentLog.init(
    {
      project_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: { model: "Projects", key: "id" },
      },
      event: {
        type: DataTypes.ENUM("assigned", "reassigned", "finished"),
        allowNull: false,
      },
      comment: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      changed_by: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: { model: "Users", key: "id" },
      },
      changed_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      sequelize,
      modelName: "AdditionalAssignmentLog",
      tableName: "AdditionalAssignmentLogs",
      timestamps: true,
      underscored: true,
      // Sin paranoid: log append-only, una fila nunca se edita ni se borra.
    }
  );
  return AdditionalAssignmentLog;
};
