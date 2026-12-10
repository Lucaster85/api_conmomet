"use strict";
const db = require("../models");
const docs = require("../services/billingDocsService");
const { recordAudit } = require("../services/auditLogService");
const { sendServerError } = require("../helpers/httpErrors");

/**
 * Archivos externos de un presupuesto (FLOWS.md §97). Se suben en cualquier estado y se borran solo en
 * borrador: una vez enviado, lo subido queda como registro de lo que se le mandó al cliente.
 * No tocan `revision` (§35): no son parte del formulario.
 */

// multer entrega el nombre leído como latin1; el navegador lo manda en UTF-8. Si la conversión no da
// un texto válido, se deja el original.
const decodeFileName = (name) => {
  const utf8 = Buffer.from(String(name), "latin1").toString("utf8");
  return utf8.includes("�") ? name : utf8;
};

const listAttachments = (budgetId) => db.BudgetAttachment.findAll({
  where: { budget_id: budgetId },
  attributes: ["id", "budget_id", "file_url", "file_name", "mime_type", "size_bytes", "createdAt"],
  include: [{ model: db.User, as: "uploader", attributes: ["id", "name", "lastname"] }],
  order: [["id", "ASC"]],
});

const history = (budgetId, action, fileName, userId) => recordAudit({
  entityType: "Budget",
  entityId: budgetId,
  action,
  fieldChanged: "attachment",
  previousValue: action === "delete" ? fileName : null,
  newValue: action === "create" ? fileName : null,
  userId,
});

module.exports = {
  // POST /budgets/:id/attachments (multipart, campo `files`).
  create: async (req, res) => {
    try {
      const budget = await db.Budget.findByPk(req.params.id, { attributes: ["id"] });
      if (!budget) return res.status(404).json({ error: "Presupuesto no encontrado." });
      const files = (req.files || []).map((file) => ({ ...file, originalname: decodeFileName(file.originalname).slice(0, 255) }));
      if (files.length === 0) return res.status(400).json({ error: "Elegí al menos un archivo." });

      const warnings = await docs.storeFiles(files, {
        folder: `budgets/${budget.id}/attachments`,
        uploadedBy: req.user.id,
        createRecord: async (record) => {
          await db.BudgetAttachment.create({ ...record, budget_id: budget.id });
          await history(budget.id, "create", record.file_name, req.user.id);
        },
      });
      return res.status(201).json({ data: await listAttachments(budget.id), warnings });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // DELETE /budgets/:id/attachments/:attachmentId — solo en borrador.
  destroy: async (req, res) => {
    try {
      const budget = await db.Budget.findByPk(req.params.id, { attributes: ["id", "status"] });
      if (!budget) return res.status(404).json({ error: "Presupuesto no encontrado." });
      const attachment = await db.BudgetAttachment.findOne({ where: { id: req.params.attachmentId, budget_id: budget.id } });
      if (!attachment) return res.status(404).json({ error: "Archivo no encontrado." });
      if (budget.status !== "draft") {
        return res.status(409).json({ error: "El presupuesto ya no está en borrador: sus archivos quedan como registro y no se pueden borrar." });
      }

      await attachment.destroy();
      await history(budget.id, "delete", attachment.file_name, req.user.id);
      await docs.removeStoredFile(attachment.file_url);
      return res.status(200).json({ data: await listAttachments(budget.id) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};
