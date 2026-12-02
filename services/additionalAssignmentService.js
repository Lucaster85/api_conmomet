"use strict";
const db = require("../models");
const { userHasPermission, notify } = require("../helpers");

/**
 * Responsables de un adicional y su bitácora (FLOWS.md §88). Lo usan el alta, PUT /additionals/:id/assign
 * y "Notificar finalización" (§50): un solo concepto de "responsables del adicional"
 * (AdditionalBudgetAssignees / budgetAssignees), con un evento en AdditionalAssignmentLogs por movimiento.
 */

const MAX_COMMENT_LENGTH = 1000;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// assignee_ids llega como array JSON; se normaliza a enteros únicos y se descarta todo lo demás.
function parseAssigneeIds(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((id) => parseInt(id, 10)).filter((id) => Number.isInteger(id)))];
}

// Comentario opcional: recortado, vacío → null, más de MAX_COMMENT_LENGTH → 400.
function parseComment(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_COMMENT_LENGTH) {
    throw httpError(400, `El comentario no puede superar los ${MAX_COMMENT_LENGTH} caracteres.`);
  }
  return trimmed;
}

/**
 * 400 si algún id no es un usuario con `permission` (admin_granted incluido, vía userHasPermission).
 * `message` es el texto del error, distinto para asignar y para finalizar.
 */
async function validateAssignees(ids, permission, message, transaction) {
  const users = await db.User.findAll({
    where: { id: ids },
    include: [
      { model: db.Role, as: "role", include: [{ model: db.Permission, as: "permissions" }] },
      { model: db.Permission, as: "permissions" },
    ],
    transaction,
  });
  const validIds = users.filter((u) => userHasPermission(u, permission)).map((u) => u.id);
  if (validIds.length !== ids.length) throw httpError(400, message);
  return validIds;
}

/** Reemplaza los responsables y deja el evento con sus destinatarios. Dentro de la transacción del llamador. */
async function recordAssignment({ project, event, comment, recipientIds, userId }, transaction) {
  await project.setBudgetAssignees(recipientIds, { transaction });
  const log = await db.AdditionalAssignmentLog.create({
    project_id: project.id,
    event,
    comment: comment || null,
    changed_by: userId,
    changed_at: new Date(),
  }, { transaction });
  await log.setRecipients(recipientIds, { transaction });
  return log;
}

/**
 * Aviso a los asignados, después del commit. Nunca rompe la operación (criterio de notifyBudgetSent).
 * El comentario va al final del cuerpo para que, si el push trunca, se corte el comentario y no el
 * mensaje.
 */
function notifyAssignment({ project, event, comment, recipientIds, userId }) {
  try {
    const isFinish = event === "finished";
    const head = isFinish
      ? `${project.code} — ${project.name} se finalizó: falta cerrar su presupuesto`
      : `${project.code} — ${project.name}`;
    notify(recipientIds, {
      type: isFinish ? "additional_finished" : "additional_assigned",
      title: isFinish ? "Adicional finalizado — cerrar presupuesto" : "Te asignaron un adicional",
      body: comment ? `${project.code}: ${comment}` : head,
      url: `/dashboard/additionals/${project.id}`,
      tag: isFinish ? `additional-finish-${project.id}` : `additional-assign-${project.id}`,
      entity: { type: "project", id: project.id },
      excludeUserId: userId,
    });
  } catch (error) {
    console.error(`[additional-assignment] error avisando el evento ${event} del adicional ${project.id}:`, error.message);
  }
}

module.exports = {
  MAX_COMMENT_LENGTH,
  httpError,
  parseAssigneeIds,
  parseComment,
  validateAssignees,
  recordAssignment,
  notifyAssignment,
};
