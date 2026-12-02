/**
 * Vocabulario de eventos que generan notificación (ver FLOWS.md flujo 37).
 *
 * Lista blanca para que `notify()` no acepte cualquier string: el `type` se usa en el frontend
 * para elegir el ícono de cada fila de la campanita, así que un tipo desconocido se vería como
 * una notificación sin ícono y nadie se enteraría del error.
 *
 * Los primeros cuatro son los que ya mandaban push antes del flujo 37 (ver flujo 28); los otros
 * seis los agregó el flujo 38, cuando los avisos del tablero pasaron a notificar también.
 */
const NOTIFICATION_TYPES = [
  // Eventos de acción: los dispara alguien haciendo click, hay un request en curso (flujos 28/37).
  "quote_request_assigned",
  "quote_request_delivered",
  "quote_request_returned",
  "budget_sent",
  "tool_in_repair_assigned",
  "oca_budget_pending",
  // Un adicional se dio por finalizado y gerencia tiene que cerrar su presupuesto (flujo 50).
  "additional_finished",
  // Te asignaron (o reasignaron) un adicional, con comentario opcional (flujo 88).
  "additional_assigned",
  // Eventos de reloj: no los dispara nadie, los dispara el calendario. Los genera el barrido
  // oportunista de services/expirationNotifier.js (flujo 38). Que "por vencer" y "vencido" sean
  // tipos distintos es lo que hace que un documento vuelva a avisar al pasar de uno al otro.
  "document_expiring",
  "document_expired",
  "epp_expiring",
  "epp_expired",
  // Una póliza de caución con vencimiento está por vencer o venció (flujo 69). Mismo criterio que documentos y EPP: dos tipos, para que avise de nuevo al pasar de uno a otro.
  "surety_bond_expiring",
  "surety_bond_expired",
  // Una nota rápida personal que venció o vence hoy (flujo 48, etapa 3). Un solo tipo para "hoy" y
  // "vencida": a diferencia de documentos/EPP, no hay que re-avisar al pasar de uno a otro — la nota
  // avisa una vez, y solo vuelve a avisar si el usuario le cambia el vencimiento.
  "quick_note_due",
  // Llegó una consulta por el formulario de contacto de la web (flujo 58). Lo dispara un visitante
  // sin usuario; se avisa por permiso (`contact_inquiries_read`), no a un destinatario puntual.
  "contact_inquiry_received",
  // Llegó una postulación por "Trabajá con nosotros", o la misma persona volvió a mandar su CV
  // (flujo 60). Mismo criterio: lo dispara alguien sin usuario, se avisa por permiso (`candidates_read`).
  "job_application_received",
  // Te asignaron (o reprogramaron) una entrevista a un postulante (flujo 61). A diferencia de las
  // dos anteriores sí tiene destinatarios puntuales: los entrevistadores elegidos.
  "candidate_interview_assigned",
  // Una FCE pasó a Aceptada o a Rechazada según ARCA (flujo 78). Lo detecta la sincronización del seguimiento de FCE, no una acción de quien lo recibe; se avisa por permiso (`invoices_read`).
  "fce_accepted",
  "fce_rejected",
];

function isValidNotificationType(type) {
  return NOTIFICATION_TYPES.includes(type);
}

module.exports = { NOTIFICATION_TYPES, isValidNotificationType };
