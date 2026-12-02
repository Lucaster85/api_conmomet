"use strict";

/**
 * Backfill de la bitácora de asignaciones de adicionales (FLOWS.md §88): por cada adicional al que ya se
 * le notificó la finalización (§50), un evento `finished` con `changed_by = finish_notified_by`,
 * `changed_at = finish_notified_at`, sin comentario, y como destinatarios los responsables actuales
 * (AdditionalBudgetAssignees).
 *
 * Idempotente: no inserta si el adicional ya tiene un `finished`, y solo agrega destinatarios a eventos
 * `finished` que no tengan ninguno (uno real siempre tiene al menos uno). Los adicionales con
 * `finish_notified_by` en null (usuario borrado) quedan sin evento: changed_by es obligatorio.
 * Exportada aparte para poder probarla, como backfillFollowupUsers (§51).
 */
async function backfillFinishedEvents(queryInterface) {
  await queryInterface.sequelize.query(`
    INSERT INTO AdditionalAssignmentLogs (project_id, event, comment, changed_by, changed_at, created_at, updated_at)
    SELECT p.id, 'finished', NULL, p.finish_notified_by, p.finish_notified_at, NOW(), NOW()
    FROM Projects p
    WHERE p.is_additional = 1
      AND p.finish_notified_at IS NOT NULL
      AND p.finish_notified_by IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM AdditionalAssignmentLogs l WHERE l.project_id = p.id AND l.event = 'finished'
      )
  `);
  await queryInterface.sequelize.query(`
    INSERT INTO additional_assignment_log_recipient (log_id, user_id, created_at, updated_at)
    SELECT l.id, a.user_id, NOW(), NOW()
    FROM AdditionalAssignmentLogs l
    JOIN AdditionalBudgetAssignees a ON a.project_id = l.project_id
    WHERE l.event = 'finished'
      AND NOT EXISTS (SELECT 1 FROM additional_assignment_log_recipient r WHERE r.log_id = l.id)
  `);
}

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await backfillFinishedEvents(queryInterface);
  },

  // Sin down de datos: las tablas las borra el down de 20261202100001/2.
  async down() {},

  backfillFinishedEvents,
};
