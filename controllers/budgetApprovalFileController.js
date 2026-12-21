"use strict";
const db = require("../models");
const docs = require("../services/billingDocsService");
const { recordAudit } = require("../services/auditLogService");
const { sendServerError } = require("../helpers/httpErrors");

/**
 * Documentos firmados por el cliente (FLOWS.md §114). Se suman y se borran con el presupuesto APROBADO (antes: uno solo, que se subía al aprobar). No tocan `revision` (§35).
 * Los que llegan junto con la aprobación (PUT /budgets/:id/status) los guarda `saveApprovalFiles`, que también usa este controller.
 */

// multer entrega el nombre leído como latin1; el navegador lo manda en UTF-8 (mismo criterio que budgetAttachmentController).
const decodeFileName = (name) => {
  const utf8 = Buffer.from(String(name), "latin1").toString("utf8");
  return utf8.includes("�") ? name : utf8;
};

const listApprovalFiles = (budgetId, options = {}) => db.BudgetApprovalFile.findAll({
  where: { budget_id: budgetId },
  attributes: ["id", "budget_id", "file_url", "file_name", "mime_type", "size_bytes", "createdAt"],
  include: [{ model: db.User, as: "uploader", attributes: ["id", "name", "lastname"] }],
  order: [["id", "ASC"]],
  ...options,
});

const history = (budgetId, action, fileName, userId) => recordAudit({
  entityType: "Budget",
  entityId: budgetId,
  action,
  fieldChanged: "approval_file",
  previousValue: action === "delete" ? fileName : null,
  newValue: action === "create" ? fileName : null,
  userId,
});

/** Sube los archivos a R2 y los registra (con su rastro en el historial). Devuelve los avisos de lo que no se pudo subir. */
function saveApprovalFiles(budgetId, rawFiles, userId) {
  const files = (rawFiles || []).map((file) => ({ ...file, originalname: decodeFileName(file.originalname).slice(0, 255) }));
  return docs.storeFiles(files, {
    folder: `budgets/${budgetId}/approval`,
    uploadedBy: userId,
    createRecord: async (record) => {
      await db.BudgetApprovalFile.create({ ...record, budget_id: budgetId });
      await history(budgetId, "create", record.file_name, userId);
    },
  });
}

module.exports = {
  listApprovalFiles,
  saveApprovalFiles,

  // POST /budgets/:id/approval-files (multipart, campo `files`) — solo con el presupuesto aprobado.
  create: async (req, res) => {
    try {
      const budget = await db.Budget.findByPk(req.params.id, { attributes: ["id", "status"] });
      if (!budget) return res.status(404).json({ error: "Presupuesto no encontrado." });
      if (budget.status !== "approved") return res.status(409).json({ error: "Los documentos firmados se cargan en un presupuesto aprobado." });
      if (!req.files || req.files.length === 0) return res.status(400).json({ error: "Elegí al menos un archivo." });

      const warnings = await saveApprovalFiles(budget.id, req.files, req.user.id);
      return res.status(201).json({ data: await listApprovalFiles(budget.id), warnings });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // DELETE /budgets/:id/approval-files/:fileId — un documento cargado por error. Queda en el historial.
  destroy: async (req, res) => {
    try {
      const budget = await db.Budget.findByPk(req.params.id, { attributes: ["id"] });
      if (!budget) return res.status(404).json({ error: "Presupuesto no encontrado." });
      const file = await db.BudgetApprovalFile.findOne({ where: { id: req.params.fileId, budget_id: budget.id } });
      if (!file) return res.status(404).json({ error: "Archivo no encontrado." });

      await file.destroy();
      await history(budget.id, "delete", file.file_name, req.user.id);
      await docs.removeStoredFile(file.file_url);
      return res.status(200).json({ data: await listApprovalFiles(budget.id) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};
