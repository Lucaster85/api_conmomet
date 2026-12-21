"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

module.exports = () => {
  class Budget extends Model {
    static associate(models) {
      Budget.belongsTo(models.Client, { foreignKey: "client_id", as: "client" });
      Budget.belongsTo(models.AdjustmentType, { foreignKey: "adjustment_type", targetKey: "key", as: "adjustmentType", constraints: false });
      Budget.hasMany(models.BudgetAttachment, { foreignKey: "budget_id", as: "attachments" });
      Budget.hasMany(models.BudgetApprovalFile, { foreignKey: "budget_id", as: "approvalFiles" });
      Budget.belongsTo(models.Plant, { foreignKey: "plant_id", as: "plant" });
      Budget.belongsTo(models.Project, { foreignKey: "project_id", as: "project" });
      Budget.belongsTo(models.Project, { foreignKey: "parent_project_id", as: "parentProject" });
      Budget.belongsTo(models.Project, { foreignKey: "existing_project_id", as: "existingProject" });
      Budget.belongsTo(models.User, { foreignKey: "created_by", as: "createdBy" });
      Budget.belongsTo(models.User, { foreignKey: "approved_by", as: "approvedBy" });
      Budget.belongsTo(models.User, { foreignKey: "last_edited_by", as: "lastEditedBy" });
      // Quien envió el presupuesto = responsable de conseguir la respuesta del cliente (FLOWS.md §51).
      Budget.belongsTo(models.User, { foreignKey: "followup_user_id", as: "followupUser" });
      Budget.belongsTo(models.ClientSupervisor, { foreignKey: "approved_by_supervisor_id", as: "approvedBySupervisor" });
      Budget.belongsTo(models.QuoteRequest, { foreignKey: "quote_request_id", as: "quoteRequest" });
      Budget.hasMany(models.BudgetLaborLine, { foreignKey: "budget_id", as: "laborLines" });
      Budget.hasMany(models.BudgetMaterialItem, { foreignKey: "budget_id", as: "materialItems" });
    }
  }
  Budget.init({
    number: {
      type: DataTypes.STRING(30),
      allowNull: false,
      unique: true,
    },
    title: {
      type: DataTypes.STRING(200),
      allowNull: false,
    },
    client_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: { model: "Clients", key: "id" },
    },
    plant_id: {
      type: DataTypes.INTEGER,
      references: { model: "Plants", key: "id" },
    },
    status: {
      type: DataTypes.ENUM("draft", "sent", "approved", "rejected"),
      allowNull: false,
      defaultValue: "draft",
    },
    currency: {
      type: DataTypes.ENUM("ARS", "USD"),
      allowNull: false,
      defaultValue: "ARS",
      comment: "Moneda por defecto del presupuesto. Cada línea puede overridearla individualmente.",
    },
    parent_project_id: {
      type: DataTypes.INTEGER,
      references: { model: "Projects", key: "id" },
      comment: "Si el presupuesto es un adicional de un proyecto existente",
    },
    project_id: {
      type: DataTypes.INTEGER,
      references: { model: "Projects", key: "id" },
      comment: "Proyecto/subproyecto generado (o vinculado) al aprobar este presupuesto",
    },
    existing_project_id: {
      type: DataTypes.INTEGER,
      references: { model: "Projects", key: "id" },
      comment: "Proyecto raíz ya existente al que este presupuesto se vincula sin generar uno nuevo (mutuamente excluyente con parent_project_id)",
    },
    description: {
      type: DataTypes.TEXT,
      comment: "HTML saneado (helpers/richText.js) con el formato del editor. Un texto que no empieza con una etiqueta es texto plano de antes de que existiera el editor.",
    },
    advance_percent: {
      type: DataTypes.DECIMAL(5, 2),
      allowNull: true,
      comment: "Anticipo propuesto (% del total). NULL = no definido, 0 = sin anticipo. No es definitivo: lo fija la OC del cliente (FLOWS.md §110).",
    },
    allows_adjustment: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
      comment: "Actualización de precios propuesta. NULL = no definido, false = sin actualización, true = con actualización (adjustment_type obligatorio).",
    },
    adjustment_type: {
      type: DataTypes.STRING(40),
      allowNull: true,
      comment: "Clave de AdjustmentTypes (catálogo configurable). La FK la crea la migración.",
    },
    adjustment_notes: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    start_date: {
      type: DataTypes.DATEONLY,
      comment: "Fecha de inicio prevista del proyecto — se traslada al Project al generar/vincular",
    },
    end_date: {
      type: DataTypes.DATEONLY,
    },
    validity_days: {
      type: DataTypes.INTEGER,
      defaultValue: 15,
      comment: "Días de vigencia desde sent_at. Solo informativo/advertencia — no bloquea aprobar un presupuesto vencido.",
    },
    sent_at: {
      type: DataTypes.DATE,
    },
    followup_user_id: {
      type: DataTypes.INTEGER,
      allowNull: true,
      references: { model: "Users", key: "id" },
      comment: "Quien envió el presupuesto: responsable del seguimiento de la respuesta del cliente. No cambia al aprobar/rechazar (queda de historial).",
    },
    approved_at: {
      type: DataTypes.DATE,
    },
    rejected_at: {
      type: DataTypes.DATE,
    },
    rejection_reason: {
      type: DataTypes.TEXT,
    },
    approved_by: {
      type: DataTypes.INTEGER,
      references: { model: "Users", key: "id" },
    },
    approved_document_url: {
      type: DataTypes.STRING(500),
      comment: "LEGADO: el documento firmado de antes de BudgetApprovalFiles (FLOWS.md §114). Ya no se escribe; la migración lo copió a la tabla nueva.",
    },
    approved_by_supervisor_id: {
      type: DataTypes.INTEGER,
      references: { model: "ClientSupervisors", key: "id" },
      comment: "Quién aprobó del lado del cliente (contacto externo, opcional) — distinto de approved_by, que es el usuario interno que cargó la aprobación",
    },
    notes: {
      type: DataTypes.TEXT,
    },
    // El cliente no emite OC para este presupuesto: deja de salir el aviso "Presupuesto aprobado sin OC" (PLAN_ARCA.md §3.1).
    purchase_order_not_required: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    work_order_number: {
      type: DataTypes.STRING(100),
      allowNull: true,
      comment: "N° de OT libre que asigna el cliente — solo para rastreo, no se valida formato ni unicidad",
    },
    // El número con el que el cliente identifica ESTE presupuesto (lo referencian sus OC). No es el
    // N° de cotización de la PC (QuoteRequest.client_quote_number identifica el pedido, no nuestra
    // respuesta): puede haber varios presupuestos de la misma PC con números distintos. FLOWS.md §79.
    client_budget_number: {
      type: DataTypes.STRING(100),
      allowNull: true,
      comment: "N° con el que el CLIENTE identifica este presupuesto (el que referencian sus OC) — texto libre, no se valida formato ni unicidad",
    },
    labor_discount_percent: {
      type: DataTypes.DECIMAL(5, 2),
      allowNull: false,
      defaultValue: 0,
      comment: "Bonificación % sobre el subtotal de mano de obra, aplicable desde 'sent' en adelante",
    },
    material_discount_percent: {
      type: DataTypes.DECIMAL(5, 2),
      allowNull: false,
      defaultValue: 0,
      comment: "Bonificación % sobre el subtotal de materiales, aplicable desde 'sent' en adelante",
    },
    created_by: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: { model: "Users", key: "id" },
    },
    quote_request_id: {
      type: DataTypes.INTEGER,
      allowNull: true,
      references: { model: "QuoteRequests", key: "id" },
      comment: "Pedido de Cotización que originó este presupuesto (opcional — un presupuesto se puede seguir creando sin PC)",
    },
    unify_print_items: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
      comment: "Presentación: mano de obra y materiales en un ítem cada uno al imprimir/exportar (FLOWS.md §97)",
    },
    revision: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
      comment: "Control de concurrencia optimista: cada guardado de laborLines/materialItems lo incrementa en 1 (ver FLOWS.md §35)",
    },
    last_edited_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
      references: { model: "Users", key: "id" },
    },
    last_edited_at: {
      type: DataTypes.DATE,
      allowNull: true,
    },
  }, {
    sequelize,
    modelName: "Budget",
    tableName: "Budgets",
    timestamps: true,
    paranoid: true,
    underscored: true,
  });
  return Budget;
};
