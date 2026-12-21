const express = require("express");
const router = express.Router();
const multer = require("multer");

const { verifyToken, verifyRole, authPermission, requirePermission } = require("../middlewares");
const { publicRateLimit, honeypot } = require("../middlewares/publicForm");
const { loginRateLimit, passwordChangeRateLimit } = require("../middlewares/loginRateLimit");
const { verifyCronSecret } = require("../middlewares/cronSecret");
const { candidateFilesUpload } = require("../middlewares/candidateUpload");

const authController = require("../controllers/authController");
const userController = require("../controllers/userController");
const roleController = require("../controllers/roleController");
const permissionController = require("../controllers/permissionController");
const mediaController = require("../controllers/mediaController");
const clientController = require("../controllers/clientController");
const clientItemRateController = require("../controllers/clientItemRateController");
const providerController = require("../controllers/providerController");
const plantController = require("../controllers/plantController");
const employeeController = require("../controllers/employeeController");
const employeeSizeController = require("../controllers/employeeSizeController");
const employeeTerminationController = require("../controllers/employeeTerminationController");
const documentController = require("../controllers/documentController");
const cronController = require("../controllers/cronController");
const timeEntryController = require("../controllers/timeEntryController");
const attendanceController = require("../controllers/attendanceController");
const payPeriodController = require("../controllers/payPeriodController");
const payrollController = require("../controllers/payrollController");
const salaryAdvanceController = require("../controllers/salaryAdvanceController");
const salaryAdvanceDeletionAlertController = require("../controllers/salaryAdvanceDeletionAlertController");
const loanChangeAlertController = require("../controllers/loanChangeAlertController");
const safetyEquipmentController = require("../controllers/safetyEquipmentController");
const eppItemController = require("../controllers/eppItemController");
const contactController = require("../controllers/contactController");
const contactInquiryController = require("../controllers/contactInquiryController");
const candidateController = require("../controllers/candidateController");
const candidateInterviewController = require("../controllers/candidateInterviewController");
const publicJobApplicationController = require("../controllers/publicJobApplicationController");
const consentTextController = require("../controllers/consentTextController");
const siteContentController = require("../controllers/siteContentController");
const selfServiceController = require("../controllers/selfServiceController");
const leaveRequestController = require("../controllers/leaveRequestController");
const holidayController = require("../controllers/holidayController");
const payrollConceptController = require("../controllers/payrollConceptController");
const employeeRateController = require("../controllers/employeeRateController");
const categoriaController = require("../controllers/categoryController");
const projectController = require("../controllers/projectController");
const workDayLogController = require("../controllers/workDayLogController");
const budgetItemTypeController = require("../controllers/budgetItemTypeController");
const adjustmentTypeController = require("../controllers/adjustmentTypeController");
const budgetApprovalFileController = require("../controllers/budgetApprovalFileController");
const materialUnitController = require("../controllers/materialUnitController");
const materialController = require("../controllers/materialController");
const materialProviderController = require("../controllers/materialProviderController");
const additionalController = require("../controllers/additionalController");
const projectLogController = require("../controllers/projectLogController");
const budgetController = require("../controllers/budgetController");
const budgetAttachmentController = require("../controllers/budgetAttachmentController");
const quoteRequestController = require("../controllers/quoteRequestController");
const invoiceController = require("../controllers/invoiceController");
const fceController = require("../controllers/fceController");
const purchaseOrderController = require("../controllers/purchaseOrderController");
const suretyBondController = require("../controllers/suretyBondController");
const billingFileController = require("../controllers/billingFileController");
const budgetProgressController = require("../controllers/budgetProgressController");
const { billingFilesUpload } = require("../middlewares/billingUpload");
const documentCategoryController = require("../controllers/documentCategoryController");
const plantRequirementController = require("../controllers/plantRequirementController");
const complianceController = require("../controllers/complianceController");
const guildController = require("../controllers/guildController");
const employerCostCategoryController = require("../controllers/employerCostCategoryController");
const employerCostController = require("../controllers/employerCostController");
const payrollAdjustmentController = require("../controllers/payrollAdjustmentController");
const loanController = require("../controllers/loanController");
const systemSettingController = require("../controllers/systemSettingController");
const companySettingsController = require("../controllers/companySettingsController");
const exchangeRateController = require("../controllers/exchangeRateController");
const loanPaymentController = require("../controllers/loanPaymentController");
const rateChangeController = require("../controllers/rateChangeController");
const expenseSummaryController = require("../controllers/expenseSummaryController");
const clientSupervisorController = require("../controllers/clientSupervisorController");
const vehicleController = require("../controllers/vehicleController");
const ocaController = require("../controllers/ocaController");
const blockIfOcaBilled = require("../middlewares/ocaBilled");
const ocaMaterialsPriceMask = require("../middlewares/ocaMaterialsPriceMask");
const employeeInvitationController = require("../controllers/employeeInvitationController");
const toolTypeController = require("../controllers/toolTypeController");
const toolController = require("../controllers/toolController");
const assetAssignmentController = require("../controllers/assetAssignmentController");
const lookupController = require("../controllers/lookupController");
const fileController = require("../controllers/fileController");
const manualHoursController = require("../controllers/manualHoursController");
const pushSubscriptionController = require("../controllers/pushSubscriptionController");
const userAlertViewController = require("../controllers/userAlertViewController");
const notificationController = require("../controllers/notificationController");
const quickNoteController = require("../controllers/quickNoteController");

/* AUTH */
router.post("/auth/login", ...loginRateLimit, authController.login);

/* CONTACT (público) — escribe en la base sin usuario: tope de envíos por IP + campo trampa
   (ver middlewares/publicForm.js y FLOWS.md §58). `website` es el campo oculto del formulario. */
router.post("/public/contact", publicRateLimit(), honeypot("website"), contactController.sendContactForm);

/* TRABAJÁ CON NOSOTROS (público, ver FLOWS.md §60) — mismo tope por IP que /public/contact pero con su propio
   contador, upload de CV (multipart) y campo trampa. El honeypot va DESPUÉS de multer: el body multipart
   recién está disponible ahí. */
router.get("/public/job-applications/privacy", consentTextController.publicCurrent);
router.post("/public/job-applications", publicRateLimit(), candidateFilesUpload, honeypot("website"), publicJobApplicationController.submit);

/* CONSULTAS WEB (bandeja interna de lo que entra por /public/contact) */
router.get("/contact-inquiries", verifyToken, authPermission, contactInquiryController.list);
router.get("/contact-inquiries/:id", verifyToken, authPermission, contactInquiryController.getById);
router.put("/contact-inquiries/:id", verifyToken, authPermission, contactInquiryController.update);
router.delete("/contact-inquiries/:id", verifyToken, authPermission, contactInquiryController.destroy);

/* EMPLOYEE INVITATIONS (público) */
router.get("/public/invitations/:token", employeeInvitationController.validateToken);
router.post("/public/invitations/:token/accept", employeeInvitationController.accept);

/* WEB PUSH — clave pública (sin auth) + rotate (sin auth, ver FLOWS.md flujo 28) */
router.get("/public/push/vapid-public-key", pushSubscriptionController.getVapidPublicKey);
router.post("/push/rotate", pushSubscriptionController.rotate);

/* USER */
router.post("/users", verifyToken, authPermission, authController.create);
router.get("/users", verifyToken, authPermission, userController.getAll);
router.get("/users/:id", verifyToken, authPermission, userController.get);
router.put("/users/:id", verifyToken, authPermission, userController.update);
// Permisos particulares: solo quien tiene admin_granted los ve y los asigna (FLOWS.md §75.1).
router.put("/users/:id/permissions", verifyToken, requirePermission("admin_granted"), userController.setPermissions);
router.delete("/users/:id", verifyToken, authPermission, userController.destroy);

/* LOOKUP (solo lectura, sin authPermission) — pobla selects sin requerir permisos de gestión
   completa del recurso. Ej: un "Administrador" con users_write pero sin roles_read puede
   igual asignar un rol al crear un usuario, sin tener acceso al menú "Roles y Permisos".
   Filtrado por jerarquía: solo devuelve roles de nivel < al del usuario logueado.
   Regla general del proyecto (ver conmomet-app/CLAUDE.md): todo select que liste datos de
   otro módulo usa un endpoint de aquí, no el CRUD completo de ese módulo. Los de abajo
   existen para que "Carga de Horas" funcione sin projects_read/pay_periods_read/etc. */
router.get("/lookup/roles", verifyToken, lookupController.roles);
router.get("/lookup/projects", verifyToken, lookupController.projects);
router.get("/lookup/projects/:id/supervisors", verifyToken, lookupController.projectSupervisors);
router.get("/lookup/vehicles", verifyToken, lookupController.vehicles);
router.get("/lookup/holidays", verifyToken, lookupController.holidays);

// Archivos del bucket (privado): el frontend pide URLs firmadas de 10 minutos para mostrarlos
// (/files/signed-urls) y la descarga forzada pasa por la API (/files/download). Solo verifyToken,
// sin permiso por módulo: las keys son UUID y solo se conocen desde respuestas ya autorizadas.
router.post("/files/signed-urls", verifyToken, fileController.signedUrls);
router.get("/files/download", verifyToken, fileController.download);
router.get("/lookup/budget-item-types", verifyToken, lookupController.budgetItemTypes);
router.get("/lookup/payroll-concepts", verifyToken, lookupController.payrollConcepts);
router.get("/lookup/pay-periods", verifyToken, lookupController.payPeriods);
router.get("/lookup/categories", verifyToken, lookupController.categories);
router.get("/lookup/interviewers", verifyToken, lookupController.interviewers);
router.get("/lookup/employee-document-categories", verifyToken, lookupController.employeeDocumentCategories);
router.get("/lookup/budget-managers", verifyToken, lookupController.budgetManagers);
router.get("/lookup/additional-assignees", verifyToken, lookupController.additionalAssignees);

/* ROLE */
router.get("/roles", verifyToken, authPermission, roleController.getAll);
router.get("/roles/:id", verifyToken, authPermission, roleController.get);
router.post("/roles", verifyToken, authPermission, roleController.create);
// Duplicar: roles_write (lo deriva authPermission del POST) + roles_update, porque copia los permisos del original.
router.post("/roles/:id/duplicate", verifyToken, authPermission, requirePermission("roles_update"), roleController.duplicate);
router.put("/roles/:id/permissions", verifyToken, authPermission, roleController.setPermissions);
router.put("/roles/:id", verifyToken, authPermission, roleController.update);
router.delete("/roles/:id", verifyToken, authPermission, roleController.destroy);

/* PERMISSION */
router.get("/permissions", verifyToken, authPermission, permissionController.getAll);
router.get("/permissions/:id", verifyToken, authPermission, permissionController.get);
router.post("/permissions", verifyToken, authPermission, permissionController.create);
router.delete("/permissions/:id", verifyToken, authPermission, permissionController.destroy);

/* CLIENTE */
router.get("/clients", verifyToken, authPermission, clientController.getAll);
router.get("/clients/padron/:cuit", verifyToken, requirePermission("clients_write"), clientController.padronLookup);
router.get("/clients/:id", verifyToken, authPermission, clientController.get);
router.post("/clients", verifyToken, authPermission, clientController.create);
router.put("/clients/:id", verifyToken, authPermission, clientController.update);
router.get("/clients/:id/item-rates", verifyToken, authPermission, clientItemRateController.getAll);
router.put("/clients/:id/item-rates/:itemTypeId", verifyToken, authPermission, clientItemRateController.upsert);
router.get("/clients/:id/item-rates/:itemTypeId/history", verifyToken, authPermission, clientItemRateController.getHistory);

/* PROVEEDOR */
router.get("/providers", verifyToken, authPermission, providerController.getAll);
router.get("/providers/:id", verifyToken, authPermission, providerController.get);
router.post("/providers", verifyToken, authPermission, providerController.create);
router.put("/providers/:id", verifyToken, authPermission, providerController.update);
router.delete("/providers/:id", verifyToken, authPermission, providerController.destroy);

/* MEDIA */
// Límite de 25 MB y 5 archivos por pedido (igual que uploadQuoteRequest); sin filtro de tipo a propósito: los
// formatos son libres y cambiarlo rompería flujos. Los errores de multer los traduce el handler final de app.js.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 5 } });

router.get("/public/media/type/:type", mediaController.publicGetByType);
// Contenido editable de la landing (FLOWS.md §86): solo lectura, sin auth ni rate limit — mismo criterio que la
// anterior. El rate limit y el honeypot de middlewares/publicForm.js son para las públicas que ESCRIBEN.
router.get("/public/site", siteContentController.publicGet);

router.get("/media", verifyToken, authPermission, mediaController.getAll);
router.get("/media/type/:type", verifyToken, authPermission, mediaController.getByType);
router.get("/media/:id", verifyToken, authPermission, mediaController.get);
router.post("/media/upload", verifyToken, authPermission, upload.single('file'), mediaController.upload);
router.put("/media/reorder", verifyToken, authPermission, mediaController.reorder);
router.put("/media/:id", verifyToken, authPermission, upload.single('file'), mediaController.update);
router.delete("/media/:id", verifyToken, authPermission, mediaController.destroy);

/* PLANTAS */
router.get("/plants", verifyToken, authPermission, plantController.getAll);
router.get("/plants/:id", verifyToken, authPermission, plantController.get);
router.post("/plants", verifyToken, authPermission, plantController.create);
router.put("/plants/:id", verifyToken, authPermission, plantController.update);
router.delete("/plants/:id", verifyToken, authPermission, plantController.destroy);

/* EMPLEADOS */
router.get("/employees", verifyToken, authPermission, employeeController.getAll);
router.get("/employees/:id", verifyToken, authPermission, employeeController.get);
router.post("/employees", verifyToken, authPermission, employeeController.create);
router.put("/employees/:id", verifyToken, authPermission, employeeController.update);
router.get("/employees/:id/sizes", verifyToken, authPermission, employeeSizeController.list);
router.put("/employees/:id/sizes", verifyToken, authPermission, employeeSizeController.upsert);
router.post("/employees/:id/invite", verifyToken, authPermission, employeeInvitationController.create);
router.get("/employees/:id/invitation", verifyToken, authPermission, employeeInvitationController.getStatus);

/* DOCUMENTOS UNIFICADOS */
router.get("/documents", verifyToken, authPermission, documentController.getAll);
router.post("/documents", verifyToken, authPermission, upload.single('file'), documentController.create);
router.put("/documents/:id", verifyToken, authPermission, upload.single('file'), documentController.update);
router.delete("/documents/:id", verifyToken, authPermission, documentController.destroy);
router.post("/documents/:id/renew", verifyToken, authPermission, upload.single('file'), documentController.renew);
router.put("/documents/:id/resolve", verifyToken, authPermission, upload.single('file'), documentController.resolve);
router.get("/documents/:id/history", verifyToken, authPermission, documentController.getHistory);

/* EGRESOS DE EMPLEADOS (ver PLAN_EGRESOS.md). authPermission deriva read/write del método; editar,
   confirmar y anular no calzan en update/delete, así que van con requirePermission. */
router.get("/employee-terminations", verifyToken, authPermission, employeeTerminationController.getAll);
router.get("/employee-terminations/agreement-alerts", verifyToken, authPermission, requirePermission("employee_salaries_read"), employeeTerminationController.agreementAlerts);
// Va ANTES de /:id, igual que agreement-alerts: si quedara después, Express la matchea como
// :id = "pending-confirm-alerts" (PLAN_BAJA_QUINCENA_V2.md §1.6).
router.get("/employee-terminations/pending-confirm-alerts", verifyToken, authPermission, employeeTerminationController.pendingConfirmAlerts);
router.get("/employee-terminations/:id", verifyToken, authPermission, employeeTerminationController.get);
router.get("/employee-terminations/:id/calculation", verifyToken, authPermission, requirePermission("employee_salaries_read"), employeeTerminationController.calculation);
router.post("/employee-terminations", verifyToken, authPermission, employeeTerminationController.create);
router.put("/employee-terminations/:id", verifyToken, requirePermission("employee_terminations_write"), employeeTerminationController.update);
router.put("/employee-terminations/:id/confirm", verifyToken, requirePermission("employee_terminations_confirm"), employeeTerminationController.confirm);
router.put("/employee-terminations/:id/cancel", verifyToken, requirePermission("employee_terminations_confirm"), employeeTerminationController.cancel);
router.post("/employee-terminations/:id/final-payroll", verifyToken, requirePermission("payroll_write"), requirePermission("employee_salaries_read"), employeeTerminationController.generateFinalPayroll);
router.put("/employee-terminations/:id/final-payroll/lines/:lineId", verifyToken, requirePermission("payroll_write"), requirePermission("employee_salaries_read"), employeeTerminationController.editFinalLine);
router.post("/employee-terminations/:id/debt", verifyToken, requirePermission("employee_terminations_confirm"), requirePermission("employee_salaries_read"), employeeTerminationController.resolveDebt);
router.post("/employee-terminations/:id/agreement", verifyToken, requirePermission("termination_agreements_write"), requirePermission("employee_salaries_read"), employeeTerminationController.createAgreement);
router.put("/employee-terminations/:id/agreement", verifyToken, requirePermission("termination_agreements_write"), requirePermission("employee_salaries_read"), employeeTerminationController.updateAgreement);
router.put("/employee-terminations/:id/agreement/cancel", verifyToken, requirePermission("termination_agreements_write"), requirePermission("employee_salaries_read"), employeeTerminationController.cancelAgreement);
router.put("/employee-terminations/:id/agreement/installments/:number/pay", verifyToken, requirePermission("termination_agreements_write"), requirePermission("employee_salaries_read"), upload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), employeeTerminationController.payInstallment);
router.post("/employee-terminations/:id/documents", verifyToken, authPermission, upload.single('file'), employeeTerminationController.uploadDocument);
router.delete("/employee-terminations/:id/documents/:docId", verifyToken, requirePermission("employee_terminations_write"), employeeTerminationController.destroyDocument);

/* CRON JOBS (Expirations) */
// Protegido por un secret propio (middlewares/cronSecret.js), no por token de usuario; sin CRON_SECRET queda cerrado.
router.post("/cron/check-expirations", verifyCronSecret, cronController.checkExpirations);

/* CARGA DE HORAS */
// Horas manuales de proyectos/adicionales (FLOWS.md §56). Cuelgan de /time-entries/ para que
// authPermission exija time_entries_read/write/update sin código extra; van ANTES de las rutas
// /time-entries/:id para que "manual" no se lea como un id.
router.get("/time-entries/manual", verifyToken, authPermission, manualHoursController.list);
router.post("/time-entries/manual", verifyToken, authPermission, manualHoursController.create);
router.put("/time-entries/manual/:id/void", verifyToken, authPermission, manualHoursController.void);
router.get("/time-entries", verifyToken, authPermission, timeEntryController.getAll);
router.post("/time-entries", verifyToken, authPermission, timeEntryController.create);
router.put("/time-entries/:id", verifyToken, authPermission, timeEntryController.update);
router.put("/time-entries/:id/void", verifyToken, authPermission, timeEntryController.void);
router.put("/time-entries/:id/approve", verifyToken, authPermission, timeEntryController.approve);

/* PRESENTISMO */
router.get("/attendance", verifyToken, authPermission, attendanceController.getAll);
router.post("/attendance", verifyToken, authPermission, upload.single('file'), attendanceController.create);
router.put("/attendance/:id", verifyToken, authPermission, upload.single('file'), attendanceController.update);
// Sin permiso attendance_delete propio: borrar una falta mal cargada es parte de editarlas.
router.delete("/attendance/:id", verifyToken, requirePermission("attendance_update"), attendanceController.destroy);

/* QUINCENAS */
router.get("/pay-periods", verifyToken, authPermission, payPeriodController.getAll);
router.post("/pay-periods", verifyToken, authPermission, payPeriodController.create);
router.post("/pay-periods/sac", verifyToken, authPermission, payPeriodController.createSac);
router.put("/pay-periods/:id/close", verifyToken, authPermission, payPeriodController.close);
router.put("/pay-periods/:id/pay", verifyToken, authPermission, payPeriodController.pay);
router.get("/pay-periods/:id/usd-rate-preview", verifyToken, authPermission, payPeriodController.usdRatePreview);
router.put("/pay-periods/:id/usd-rate", verifyToken, authPermission, payPeriodController.setUsdRate);

/* LIQUIDACIÓN */
router.get("/payroll/employee/:employeeId/period-statuses", verifyToken, authPermission, payrollController.getPeriodStatusesByEmployee);
router.get("/payroll/:payPeriodId", verifyToken, authPermission, payrollController.getByPeriod);
router.post("/payroll/:payPeriodId/generate", verifyToken, authPermission, payrollController.generate);
router.get("/payroll/entry/:id/lines", verifyToken, authPermission, payrollController.getLines);
router.put("/payroll/:id", verifyToken, authPermission, payrollController.update);
// requirePermission explícito, no authPermission: authPermission derivaría payroll_delete, que no
// existe en el seed (solo payroll_read/write/update) — usarlo exigiría una migración.
router.delete("/payroll/:id", verifyToken, requirePermission("payroll_write"), payrollController.destroy);
router.put("/payroll/:id/confirm", verifyToken, authPermission, payrollController.confirm);
router.put("/payroll/:id/pay", verifyToken, authPermission, payrollController.pay);
router.put("/payroll/:id/signature", verifyToken, authPermission, upload.fields([{ name: 'signature', maxCount: 1 }]), payrollController.attachSignature);

/* ADELANTOS */
router.get("/salary-advances", verifyToken, authPermission, salaryAdvanceController.getAll);
router.post("/salary-advances", verifyToken, authPermission, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), salaryAdvanceController.create);
router.put("/salary-advances/:id", verifyToken, authPermission, salaryAdvanceController.update);
router.put("/salary-advances/:id/approve", verifyToken, authPermission, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), salaryAdvanceController.approve);
router.put("/salary-advances/:id/reject", verifyToken, authPermission, salaryAdvanceController.reject);
router.put("/salary-advances/:id/mark-paid", verifyToken, authPermission, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), salaryAdvanceController.markAsPaid);
router.put("/salary-advances/:id/payment-proof", verifyToken, authPermission, upload.single('file'), salaryAdvanceController.uploadPaymentProof);
router.put("/salary-advances/:id/reassign-period", verifyToken, authPermission, salaryAdvanceController.reassignPeriod);
router.delete("/salary-advances/:id", verifyToken, authPermission, salaryAdvanceController.delete);
router.get("/salary-advance-deletion-alerts", verifyToken, authPermission, salaryAdvanceDeletionAlertController.getAll);
router.put("/salary-advance-deletion-alerts/:id/dismiss", verifyToken, authPermission, salaryAdvanceDeletionAlertController.dismiss);
router.get("/loan-change-alerts", verifyToken, authPermission, loanChangeAlertController.getAll);

/* EPP */
router.get("/safety-equipment", verifyToken, authPermission, safetyEquipmentController.getAll);
router.post("/safety-equipment", verifyToken, authPermission, upload.single("signature"), safetyEquipmentController.create);
router.put("/safety-equipment/:id", verifyToken, authPermission, safetyEquipmentController.update);
router.delete("/safety-equipment/:id", verifyToken, authPermission, safetyEquipmentController.remove);

/* CATÁLOGO EPP */
router.get("/epp-items", verifyToken, authPermission, eppItemController.getAll);
router.post("/epp-items", verifyToken, authPermission, eppItemController.create);
router.put("/epp-items/:id", verifyToken, authPermission, eppItemController.update);
router.put("/epp-items/:id/toggle", verifyToken, authPermission, eppItemController.toggleActive);

/* SELF-SERVICE (Portal del Empleado) — solo verifyToken, sin authPermission */
router.get("/me/profile", verifyToken, selfServiceController.getMyProfile);
router.get("/me/documents", verifyToken, selfServiceController.getMyDocuments);
router.get("/me/time-entries", verifyToken, selfServiceController.getMyTimeEntries);
router.get("/me/attendance", verifyToken, selfServiceController.getMyAttendance);
router.get("/me/safety-equipment", verifyToken, selfServiceController.getMySafetyEquipment);
router.get("/me/tools-in-repair", verifyToken, selfServiceController.getMyToolsInRepair);
router.get("/me/salary-advances", verifyToken, selfServiceController.getMyAdvances);
router.post("/me/salary-advances", verifyToken, selfServiceController.requestAdvance);
router.put("/me/salary-advances/:id/cancel", verifyToken, selfServiceController.cancelMyAdvance);
router.get("/me/loans", verifyToken, selfServiceController.getMyLoans);
router.post("/me/loans", verifyToken, selfServiceController.requestLoan);
router.put("/me/loans/:id/cancel", verifyToken, selfServiceController.cancelMyLoan);
router.get("/me/payroll", verifyToken, selfServiceController.getMyPayroll);
router.get("/me/leave-requests", verifyToken, selfServiceController.getMyLeaveRequests);
router.get("/me/vacation-balance", verifyToken, selfServiceController.getMyVacationBalance);
router.put("/me/password", verifyToken, passwordChangeRateLimit, userController.changeMyPassword);
router.get("/me/push-subscriptions", verifyToken, pushSubscriptionController.status);
router.post("/me/push-subscriptions", verifyToken, pushSubscriptionController.subscribe);
router.post("/me/push-subscriptions/test", verifyToken, pushSubscriptionController.test);
router.post("/me/push-subscriptions/unsubscribe", verifyToken, pushSubscriptionController.unsubscribe);
// Acuse de vista de los avisos del tablero (FLOWS.md flujo 36). Va en /me/* y SIN authPermission
// a propósito: son las vistas propias de cada usuario, no hay nada que gatear por rol — y acá
// authPermission derivaría `me_read`/`me_write`, que no existen → 403 garantizado.
router.get("/me/alert-views", verifyToken, userAlertViewController.getAll);
router.post("/me/alert-views", verifyToken, userAlertViewController.markSeen);
router.delete("/me/alert-views", verifyToken, userAlertViewController.reset);
// Campanita de notificaciones (FLOWS.md flujo 37). Mismo criterio que alert-views: /me/* sin
// authPermission — las notificaciones de un usuario son suyas, no hay rol que las gatee.
router.get("/me/notifications", verifyToken, notificationController.getAll);
router.get("/me/notifications/unread-count", verifyToken, notificationController.unreadCount);
router.post("/me/notifications/read-all", verifyToken, notificationController.markAllRead);
router.post("/me/notifications/:id/read", verifyToken, notificationController.markRead);
// Notas rápidas personales (FLOWS.md, flujo de Notas rápidas). Mismo criterio que alert-views y
// notifications: /me/* sin authPermission — las notas son del usuario, no hay rol que las gatee.
router.get("/me/quick-notes", verifyToken, quickNoteController.getAll);
router.post("/me/quick-notes", verifyToken, quickNoteController.create);
router.put("/me/quick-notes/:id", verifyToken, quickNoteController.update);
router.delete("/me/quick-notes/:id", verifyToken, quickNoteController.remove);
router.post("/me/quick-notes/:id/restore", verifyToken, quickNoteController.restore);

/* LICENCIAS Y VACACIONES */
const uploadLeave = multer({ storage: multer.memoryStorage() });
router.get("/leave-requests", verifyToken, authPermission, leaveRequestController.getAll);
router.get("/leave-requests/balance/:employeeId", verifyToken, authPermission, leaveRequestController.getBalance);
router.post("/leave-requests", verifyToken, authPermission, uploadLeave.single('file'), leaveRequestController.create);
router.put("/leave-requests/:id/approve", verifyToken, authPermission, leaveRequestController.approve);
router.put("/leave-requests/:id/reject", verifyToken, authPermission, leaveRequestController.reject);
router.put("/leave-requests/:id/cancel", verifyToken, authPermission, leaveRequestController.cancel);

/* FERIADOS */
router.get("/holidays", verifyToken, authPermission, holidayController.getAll);
router.post("/holidays", verifyToken, authPermission, holidayController.create);
router.post("/holidays/bulk", verifyToken, authPermission, holidayController.bulkCreate);
router.put("/holidays/:id", verifyToken, authPermission, holidayController.update);
router.delete("/holidays/:id", verifyToken, authPermission, holidayController.destroy);

/* CONCEPTOS DE LIQUIDACIÓN */
router.get("/payroll-concepts", verifyToken, authPermission, payrollConceptController.getAll);
router.post("/payroll-concepts", verifyToken, authPermission, payrollConceptController.create);
router.put("/payroll-concepts/:id", verifyToken, authPermission, payrollConceptController.update);
router.delete("/payroll-concepts/:id", verifyToken, authPermission, payrollConceptController.destroy);

/* TARIFAS POR EMPLEADO */
router.get("/employee-rates/:employeeId", verifyToken, authPermission, employeeRateController.getByEmployee);
router.post("/employee-rates", verifyToken, authPermission, employeeRateController.upsert);
router.post("/employee-rates/bulk", verifyToken, authPermission, employeeRateController.bulkSave);
router.delete("/employee-rates/:id", verifyToken, authPermission, employeeRateController.destroy);

/* CATEGORIES */
router.get("/categories", verifyToken, authPermission, categoriaController.getAll);
router.get("/categories/:id", verifyToken, authPermission, categoriaController.get);
router.post("/categories", verifyToken, authPermission, categoriaController.create);
router.put("/categories/:id", verifyToken, authPermission, categoriaController.update);
router.delete("/categories/:id", verifyToken, authPermission, categoriaController.destroy);
router.post("/categories/:id/apply-bonus", verifyToken, authPermission, categoriaController.applyBonus);

/* PROYECTOS */
router.get("/projects", verifyToken, authPermission, projectController.getAll);
router.get("/projects/:id", verifyToken, authPermission, projectController.get);
router.post("/projects", verifyToken, authPermission, projectController.create);
router.put("/projects/:id", verifyToken, authPermission, projectController.update);
router.delete("/projects/:id", verifyToken, authPermission, projectController.destroy);
router.get("/projects/:id/work-day-logs", verifyToken, authPermission, workDayLogController.getWeek);
router.get("/projects/:id/work-day-logs/all", verifyToken, authPermission, workDayLogController.getAll);
router.put("/projects/:id/work-day-logs", verifyToken, authPermission, workDayLogController.upsertWeek);

/* RUBROS DE PRESUPUESTO */
router.get("/budget-item-types", verifyToken, authPermission, budgetItemTypeController.getAll);
router.post("/budget-item-types", verifyToken, authPermission, budgetItemTypeController.create);
router.put("/budget-item-types/:id", verifyToken, authPermission, budgetItemTypeController.update);
router.delete("/budget-item-types/:id", verifyToken, authPermission, budgetItemTypeController.destroy);

/* UNIDADES DE MEDIDA (materiales de presupuesto) */
router.get("/material-units", verifyToken, authPermission, materialUnitController.getAll);
router.post("/material-units", verifyToken, authPermission, materialUnitController.create);
router.put("/material-units/:id", verifyToken, authPermission, materialUnitController.update);
router.delete("/material-units/:id", verifyToken, authPermission, materialUnitController.destroy);

/* MATERIALES (catálogo con costo real, para margen por obra) */
// Proveedores (ABM rápido, solo nombre) — van ANTES de /materials/:id para no chocar con él.
router.get("/materials/providers", verifyToken, authPermission, materialProviderController.getAll);
router.post("/materials/providers", verifyToken, authPermission, materialProviderController.create);
router.put("/materials/providers/:id", verifyToken, authPermission, materialProviderController.update);
router.delete("/materials/providers/:id", verifyToken, authPermission, materialProviderController.destroy);
router.get("/materials", verifyToken, authPermission, materialController.getAll);
router.post("/materials", verifyToken, authPermission, materialController.create);
router.put("/materials/:id", verifyToken, authPermission, materialController.update);
router.delete("/materials/:id", verifyToken, authPermission, materialController.destroy);
router.post("/materials/import", verifyToken, authPermission, materialController.importCommit);
router.post("/materials/import-preview", verifyToken, authPermission, upload.single("file"), materialController.importPreview);
router.get("/materials/:id/cost-history", verifyToken, authPermission, materialController.getCostHistory);

/* PRESUPUESTOS */
router.get("/budgets", verifyToken, authPermission, budgetController.getAll);
router.get("/budgets/:id", verifyToken, authPermission, budgetController.get);
router.post("/budgets", verifyToken, authPermission, budgetController.create);
router.put("/budgets/:id", verifyToken, authPermission, budgetController.update);
// Archivos externos del presupuesto (FLOWS.md §97). Permisos explícitos: por ruta pediría budgets_write /
// budgets_delete y adjuntar es modificar; budget_prices_read porque el archivo trae los precios.
router.post("/budgets/:id/attachments", verifyToken, requirePermission("budgets_update"), requirePermission("budget_prices_read"), billingFilesUpload, budgetAttachmentController.create);
// Documentos firmados por el cliente (FLOWS.md §114): se suman y se borran con el presupuesto aprobado. budgets_update explícito (adjuntar es modificar).
router.post("/budgets/:id/approval-files", verifyToken, requirePermission("budgets_update"), billingFilesUpload, budgetApprovalFileController.create);
router.delete("/budgets/:id/approval-files/:fileId", verifyToken, requirePermission("budgets_update"), budgetApprovalFileController.destroy);
router.delete("/budgets/:id/attachments/:attachmentId", verifyToken, requirePermission("budgets_update"), requirePermission("budget_prices_read"), budgetAttachmentController.destroy);
router.delete("/budgets/:id", verifyToken, authPermission, budgetController.destroy);
// Presencia ("Juan Pérez está editando esto"): heartbeat del diálogo de edición. PUT (no POST
// ni DELETE) a propósito — authPermission deriva el permiso del primer segmento + método, y
// budgets_update es exactamente quien puede editar (ver FLOWS.md §35).
router.put("/budgets/:id/edit-session", verifyToken, authPermission, budgetController.editSession);
// El documento firmado llega como `files` (varios) o `file` (uno, formato anterior). FLOWS.md §114.
router.put("/budgets/:id/status", verifyToken, authPermission, upload.fields([{ name: "file", maxCount: 1 }, { name: "files", maxCount: 5 }]), budgetController.changeStatus);
router.put("/budgets/:id/discount", verifyToken, authPermission, budgetController.applyDiscount);
// Cargar el N° del cliente después de enviar (FLOWS.md §79): budgets_update lo resuelve authPermission.
router.put("/budgets/:id/client-budget-number", verifyToken, authPermission, budgetController.setClientBudgetNumber);
// Unificar ítems al imprimir/exportar (FLOWS.md §97): budgets_update lo resuelve authPermission.
router.put("/budgets/:id/print-options", verifyToken, authPermission, budgetController.setPrintOptions);
// Historial de cambios (ver FLOWS.md §35, Etapa 3) — deriva budgets_read, sin permiso nuevo.
router.get("/budgets/:id/history", verifyToken, authPermission, budgetController.history);
router.post("/budgets/:id/generate-project", verifyToken, authPermission, budgetController.generateProject);
router.post("/budgets/:id/duplicate", verifyToken, authPermission, budgetController.duplicate);
// Parseo "stateless" de Excel: no requiere que el presupuesto exista todavía (puede usarse
// mientras se está creando uno nuevo, antes del primer submit).
router.post("/budgets/materials/import", verifyToken, authPermission, upload.single("file"), budgetController.importMaterials);

/* PEDIDOS DE COTIZACIÓN (PC) */
// Formato libre (PDF, Word, lo que mande el cliente) — memoryStorage sin fileFilter, igual que
// el resto del repo, pero con límite de tamaño propio (el resto de las instancias de multer no
// tienen límite, ver FLOWS.md).
const uploadQuoteRequest = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

router.get("/quote-requests", verifyToken, authPermission, quoteRequestController.getAll);
router.get("/quote-requests/:id", verifyToken, authPermission, quoteRequestController.get);
router.get("/quote-requests/:id/history", verifyToken, authPermission, quoteRequestController.history);
router.post("/quote-requests", verifyToken, authPermission, uploadQuoteRequest.array("files"), quoteRequestController.create);
router.put("/quote-requests/:id", verifyToken, authPermission, quoteRequestController.update);
router.put("/quote-requests/:id/status", verifyToken, authPermission, quoteRequestController.changeStatus);
router.post("/quote-requests/:id/files", verifyToken, authPermission, uploadQuoteRequest.array("files"), quoteRequestController.addFiles);
router.delete("/quote-requests/:id/files/:fileId", verifyToken, authPermission, quoteRequestController.removeFile);
router.delete("/quote-requests/:id", verifyToken, authPermission, quoteRequestController.destroy);

/* SEGUIMIENTO DE PROYECTOS/ADICIONALES (notas con fecha y fotos, solo agregar) */
// Fotos de las notas (sacadas con el celular): solo imágenes, con tope de tamaño y de cantidad.
const projectLogUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 8 },
  fileFilter: (req, file, cb) => (file.mimetype.startsWith("image/") ? cb(null, true) : cb(new Error("Solo se pueden adjuntar imágenes."))),
}).array("files", 8);
const projectLogFiles = (req, res, next) => projectLogUpload(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));
router.get("/project-logs/:projectId", verifyToken, authPermission, projectLogController.list);
router.post("/project-logs/:projectId", verifyToken, authPermission, projectLogFiles, projectLogController.create);

/* POSTULANTES (carga interna de personas que se presentan a trabajar, ver FLOWS.md §59) */
// Las rutas fijas (check-duplicates) van ANTES de /candidates/:id para no chocar con él.
router.get("/candidates", verifyToken, authPermission, candidateController.getAll);
router.get("/candidates/check-duplicates", verifyToken, authPermission, candidateController.checkDuplicates);
router.get("/candidates/interviews/upcoming", verifyToken, authPermission, candidateInterviewController.upcoming);
router.get("/candidates/:id", verifyToken, authPermission, candidateController.getById);
router.get("/candidates/:id/history", verifyToken, authPermission, candidateController.history);
router.post("/candidates", verifyToken, authPermission, candidateFilesUpload, candidateController.create);
router.put("/candidates/:id", verifyToken, authPermission, candidateController.update);
router.delete("/candidates/:id", verifyToken, authPermission, candidateController.destroy);
router.post("/candidates/:id/files", verifyToken, authPermission, candidateFilesUpload, candidateController.addFiles);
router.delete("/candidates/:id/files/:fileId", verifyToken, authPermission, candidateController.removeFile);
router.post("/candidates/:id/applications", verifyToken, authPermission, candidateController.createApplication);
router.put("/candidates/:id/applications/:applicationId/stage", verifyToken, authPermission, candidateController.changeStage);
router.post("/candidates/:id/interviews", verifyToken, authPermission, candidateInterviewController.create);
router.put("/candidates/:id/interviews/:interviewId", verifyToken, authPermission, candidateInterviewController.update);
router.put("/candidates/:id/interviews/:interviewId/result", verifyToken, authPermission, candidateInterviewController.result);

/* ADICIONALES (proyectos urgentes con o sin padre) */
// Las rutas fijas van ANTES de /additionals/:id para no chocar con él.
router.get("/additionals", verifyToken, authPermission, additionalController.getAll);
router.get("/additionals/parent-options", verifyToken, authPermission, additionalController.parentOptions);
// Catálogo de materiales para la carga de materiales desde el adicional: reusa los handlers de
// Materiales, pero bajo /additionals para que lo resuelva additionals_* — así un usuario con solo
// esos permisos puede cargar materiales sin materials_* (el costo sigue gateado por
// material_costs_read dentro de cada handler).
router.get("/additionals/catalog/clients", verifyToken, authPermission, additionalController.catalogClients);
router.get("/additionals/catalog/plants", verifyToken, authPermission, additionalController.catalogPlants);
router.get("/additionals/catalog/materials", verifyToken, authPermission, materialController.getAll);
router.get("/additionals/catalog/units", verifyToken, authPermission, materialUnitController.getAll);
router.get("/additionals/catalog/providers", verifyToken, authPermission, materialProviderController.getAll);
router.post("/additionals/catalog/materials", verifyToken, authPermission, materialController.create);
router.post("/additionals/catalog/units", verifyToken, authPermission, materialUnitController.create);
router.post("/additionals/catalog/providers", verifyToken, authPermission, materialProviderController.create);
router.get("/additionals/:id", verifyToken, authPermission, additionalController.get);
router.post("/additionals", verifyToken, authPermission, additionalController.create);
router.put("/additionals/:id", verifyToken, authPermission, additionalController.update);
router.put("/additionals/:id/materials", verifyToken, authPermission, additionalController.updateMaterials);
router.put("/additionals/:id/finish", verifyToken, authPermission, additionalController.finish);
// Asignación de responsables + bitácora (FLOWS.md §88): PUT → additionals_update, GET → additionals_read.
router.put("/additionals/:id/assign", verifyToken, authPermission, additionalController.assign);
router.get("/additionals/:id/history", verifyToken, authPermission, additionalController.history);
router.post("/additionals/:id/budgets", verifyToken, authPermission, additionalController.newBudget);
router.delete("/additionals/:id", verifyToken, authPermission, additionalController.destroy);

/* CATEGORÍAS DE DOCUMENTOS */
router.get("/document-categories", verifyToken, authPermission, documentCategoryController.getAll);
router.get("/document-categories/:id", verifyToken, authPermission, documentCategoryController.get);
router.post("/document-categories", verifyToken, authPermission, documentCategoryController.create);
router.put("/document-categories/:id", verifyToken, authPermission, documentCategoryController.update);
router.delete("/document-categories/:id", verifyToken, authPermission, documentCategoryController.destroy);

/* REQUISITOS DE PLANTA */
router.get("/plants/:id/requirements", verifyToken, authPermission, plantRequirementController.getAll);
router.post("/plants/:id/requirements", verifyToken, authPermission, plantRequirementController.create);
router.put("/plants/:id/requirements/:reqId", verifyToken, authPermission, plantRequirementController.update);
router.delete("/plants/:id/requirements/:reqId", verifyToken, authPermission, plantRequirementController.destroy);

/* HABILITACIONES / COMPLIANCE */
router.get("/plants/:id/compliance", verifyToken, authPermission, complianceController.getPlantCompliance);
router.get("/projects/:id/team", verifyToken, authPermission, complianceController.getProjectTeam);


/* GREMIOS */
router.get("/guilds", verifyToken, authPermission, guildController.getAll);
router.get("/guilds/:id", verifyToken, authPermission, guildController.getById);
router.post("/guilds", verifyToken, authPermission, guildController.create);
router.put("/guilds/:id", verifyToken, authPermission, guildController.update);
router.delete("/guilds/:id", verifyToken, authPermission, guildController.delete);
router.post("/guilds/:id/apply-increase", verifyToken, authPermission, guildController.applyIncrease);

/* COSTOS LABORALES - CATEGORIAS */
router.get("/employer-cost-categories", verifyToken, authPermission, employerCostCategoryController.getAll);
router.get("/employer-cost-categories/:id", verifyToken, authPermission, employerCostCategoryController.getById);
router.post("/employer-cost-categories", verifyToken, authPermission, employerCostCategoryController.create);
router.put("/employer-cost-categories/:id", verifyToken, authPermission, employerCostCategoryController.update);
router.delete("/employer-cost-categories/:id", verifyToken, authPermission, employerCostCategoryController.delete);

/* COSTOS LABORALES */
router.get("/employer-costs", verifyToken, authPermission, employerCostController.getAll);
router.get("/employer-costs/:id", verifyToken, authPermission, employerCostController.getById);
router.post("/employer-costs", verifyToken, authPermission, upload.single('file'), employerCostController.create);
router.put("/employer-costs/:id", verifyToken, authPermission, upload.single('file'), employerCostController.update);
router.delete("/employer-costs/:id", verifyToken, authPermission, employerCostController.delete);

/* AJUSTES DE LIQUIDACION */
router.get("/payroll-adjustments", verifyToken, authPermission, payrollAdjustmentController.getAll);
router.post("/payroll-adjustments", verifyToken, authPermission, payrollAdjustmentController.create);
// Mismo permiso que cargar un ajuste a mano (primer segmento + POST): payroll_adjustments_write.
router.post("/payroll-adjustments/bulk-deposits", verifyToken, authPermission, payrollAdjustmentController.bulkDeposits);
router.post("/payroll-adjustments/loan-deduction", verifyToken, authPermission, payrollAdjustmentController.loanDeduction);
router.put("/payroll-adjustments/:id", verifyToken, authPermission, payrollAdjustmentController.update);
router.delete("/payroll-adjustments/:id", verifyToken, authPermission, payrollAdjustmentController.delete);

/* PRESTAMOS */
router.get("/loans", verifyToken, authPermission, loanController.getAll);
router.get("/loans/:id", verifyToken, authPermission, loanController.getById);
router.post("/loans", verifyToken, authPermission, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), loanController.create);
router.put("/loans/:id", verifyToken, authPermission, loanController.update);
router.put("/loans/:id/approve", verifyToken, authPermission, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), loanController.approve);
router.put("/loans/:id/reject", verifyToken, authPermission, loanController.reject);
router.put("/loans/:id/reschedule", verifyToken, authPermission, loanController.reschedule);
router.put("/loans/:id/cancel", verifyToken, authPermission, loanController.cancel);
router.post("/loans/:id/apply-interest", verifyToken, authPermission, loanController.applyInterest);
router.put("/loans/:id/interest-applications/:appId/cancel", verifyToken, authPermission, loanController.cancelInterest);
router.post("/loans/:id/settle", verifyToken, authPermission, loanController.settle);

/* FACTURACIÓN */
// Todo cuelga de /invoices: auth.js lo resuelve con invoices_read/write/update. invoices_unofficial
// e invoices_correct se chequean dentro del controller. No hay DELETE: las facturas se anulan.
// Las rutas con nombre van ANTES de /invoices/:id para no chocar con él.
// Seguimiento de FCE con ARCA (wsfecred, FLOWS.md §77): ver = invoices_read, sincronizar (POST) = invoices_write. Antes de /invoices/:id.
router.get("/invoices/fce", verifyToken, authPermission, fceController.list);
router.post("/invoices/fce/sync", verifyToken, authPermission, fceController.syncAll);
router.post("/invoices/:id/fce/sync", verifyToken, authPermission, fceController.syncOne);
router.get("/invoices/:id/fce/history", verifyToken, authPermission, fceController.history);
router.get("/invoices/billables", verifyToken, authPermission, invoiceController.billables);
router.get("/invoices/billables/:budgetId", verifyToken, authPermission, invoiceController.billable);
router.get("/invoices/client-options", verifyToken, authPermission, invoiceController.clientOptions);
// Emisión por ARCA (FLOWS.md §65). Las rutas con nombre van antes de /invoices/:id. /emit y /verify piden invoices_write (lo deriva
// authPermission del POST) Y invoices_emit: emitir es irreversible.
router.get("/invoices/arca/options", verifyToken, authPermission, invoiceController.arcaOptions);
router.get("/invoices/arca/exchange-rate", verifyToken, authPermission, invoiceController.arcaExchangeRate);
router.get("/invoices/project-options", verifyToken, authPermission, invoiceController.projectOptions);
router.get("/invoices/adjustments/ipc", verifyToken, authPermission, invoiceController.ipcVariation);
router.get("/invoices/billable-ocas", verifyToken, authPermission, invoiceController.billableOcas);
// OC del cliente, cauciones y documentos extra del presupuesto (FLOWS.md §69). Mismos permisos invoices_*; las rutas con nombre, antes de /invoices/:id.
router.get("/invoices/purchase-orders/missing", verifyToken, authPermission, purchaseOrderController.missing);
router.post("/invoices/purchase-orders", verifyToken, authPermission, billingFilesUpload, purchaseOrderController.create);
router.put("/invoices/purchase-orders/:id", verifyToken, authPermission, purchaseOrderController.update);
router.put("/invoices/purchase-orders/:id/reject", verifyToken, authPermission, purchaseOrderController.reject);
router.post("/invoices/purchase-orders/:id/replace", verifyToken, authPermission, billingFilesUpload, purchaseOrderController.replace);
router.post("/invoices/purchase-orders/:id/files", verifyToken, authPermission, billingFilesUpload, purchaseOrderController.addFiles);
router.delete("/invoices/purchase-orders/:id/files/:fileId", verifyToken, authPermission, purchaseOrderController.removeFile);
router.delete("/invoices/purchase-orders/:id", verifyToken, authPermission, purchaseOrderController.destroy);
router.put("/invoices/budgets/:budgetId/purchase-order-not-required", verifyToken, authPermission, purchaseOrderController.setNotRequired);
router.get("/invoices/surety-bonds/alerts", verifyToken, authPermission, suretyBondController.alerts);
router.post("/invoices/surety-bonds", verifyToken, authPermission, billingFilesUpload, suretyBondController.create);
router.put("/invoices/surety-bonds/:id", verifyToken, authPermission, billingFilesUpload, suretyBondController.update);
router.put("/invoices/surety-bonds/:id/release", verifyToken, authPermission, suretyBondController.release);
router.delete("/invoices/surety-bonds/:id", verifyToken, authPermission, suretyBondController.destroy);
router.post("/invoices/billing-files", verifyToken, authPermission, billingFilesUpload, billingFileController.create);
router.delete("/invoices/billing-files/:id", verifyToken, authPermission, billingFileController.destroy);
// Avance real de obra (FLOWS.md §72): medición paralela a la de horas. Mismos permisos invoices_*.
router.post("/invoices/progress-entries", verifyToken, authPermission, billingFilesUpload, budgetProgressController.create);
router.put("/invoices/progress-entries/:id", verifyToken, authPermission, budgetProgressController.update);
router.post("/invoices/progress-entries/:id/files", verifyToken, authPermission, billingFilesUpload, budgetProgressController.addFiles);
router.delete("/invoices/progress-entries/:id/files/:fileId", verifyToken, authPermission, budgetProgressController.removeFile);
router.delete("/invoices/progress-entries/:id", verifyToken, authPermission, budgetProgressController.destroy);
router.get("/invoices", verifyToken, authPermission, invoiceController.getAll);
router.get("/invoices/:id", verifyToken, authPermission, invoiceController.get);
router.post("/invoices", verifyToken, authPermission, upload.single('file'), invoiceController.create);
router.put("/invoices/:id/pay", verifyToken, authPermission, upload.single('file'), invoiceController.pay);
router.put("/invoices/:id/cancel", verifyToken, authPermission, invoiceController.cancel);
router.post("/invoices/:id/emit", verifyToken, authPermission, requirePermission("invoices_emit"), invoiceController.emit);
router.post("/invoices/:id/verify", verifyToken, authPermission, requirePermission("invoices_emit"), invoiceController.verify);
router.put("/invoices/:id/discard", verifyToken, authPermission, invoiceController.discard);
router.post("/invoices/:id/pdf", verifyToken, authPermission, invoiceController.generatePdf);
// Vista previa del borrador con el formato de la factura final (FLOWS.md §76). GET -> invoices_read.
router.get("/invoices/:id/preview-pdf", verifyToken, authPermission, invoiceController.previewPdf);
router.put("/invoices/:id", verifyToken, authPermission, upload.single('file'), invoiceController.update);

/* DATOS DE MI EMPRESA + ARCA (PLAN_ARCA.md §3.0, FLOWS.md §64) */
// requirePermission y no authPermission: el permiso que lo gobierna es company_settings_update para todo (leer incluido),
// y authPermission derivaría company_settings_read/_write, que no existen.
router.get("/company-settings", verifyToken, requirePermission("company_settings_update"), companySettingsController.get);
router.put("/company-settings/profile", verifyToken, requirePermission("company_settings_update"), companySettingsController.updateProfile);
router.post("/company-settings/points-of-sale", verifyToken, requirePermission("company_settings_update"), companySettingsController.createPointOfSale);
router.put("/company-settings/points-of-sale/:id", verifyToken, requirePermission("company_settings_update"), companySettingsController.updatePointOfSale);
router.delete("/company-settings/points-of-sale/:id", verifyToken, requirePermission("company_settings_update"), companySettingsController.deletePointOfSale);
router.post("/company-settings/bank-accounts", verifyToken, requirePermission("company_settings_update"), companySettingsController.createBankAccount);
router.put("/company-settings/bank-accounts/:id", verifyToken, requirePermission("company_settings_update"), companySettingsController.updateBankAccount);
router.delete("/company-settings/bank-accounts/:id", verifyToken, requirePermission("company_settings_update"), companySettingsController.deleteBankAccount);
router.post("/company-settings/arca/test", verifyToken, requirePermission("company_settings_update"), companySettingsController.testArcaConnection);
router.post("/company-settings/arca/validate-points-of-sale", verifyToken, requirePermission("company_settings_update"), companySettingsController.validateArcaPointsOfSale);

/* SYSTEM SETTINGS */
// GET sin authPermission a propósito: cualquier usuario logueado puede necesitar leer el tope
// de préstamo (ej. el portal, para validar antes de enviar un pedido), no solo administración.
router.get("/system-settings", verifyToken, systemSettingController.get);
router.put("/system-settings", verifyToken, authPermission, systemSettingController.update);
// Texto de privacidad de "Trabajá con nosotros" (FLOWS.md §63): versionado, solo agregar. requirePermission y no
// authPermission porque el permiso que lo gobierna es el mismo de la configuración (system_settings_update) y
// authPermission derivaría `system_settings_read`/`_write`, que no existen.
router.get("/system-settings/privacy-texts", verifyToken, requirePermission("system_settings_update"), consentTextController.list);
router.post("/system-settings/privacy-texts", verifyToken, requirePermission("system_settings_update"), consentTextController.create);

/* TIPOS DE ACTUALIZACIÓN (FLOWS.md §109) — catálogo configurable (IPC INDEC, UOCRA, Otro y los que se agreguen). La lectura es para cualquier usuario
   autenticado (la usan la OC, el diálogo de ajuste y los listados); el alta y la edición cuelgan del mismo permiso que el resto de Configuración General.
   Sin DELETE: un tipo se desactiva. */
router.get("/adjustment-types", verifyToken, adjustmentTypeController.list);
router.post("/adjustment-types", verifyToken, requirePermission("system_settings_update"), adjustmentTypeController.create);
router.put("/adjustment-types/:id", verifyToken, requirePermission("system_settings_update"), adjustmentTypeController.update);

/* SITIO PÚBLICO (FLOWS.md §86 y §90) — contenido editable de la landing: textos de bloques, servicios, clientes y enlaces.
   Va bajo /system-settings/* y con requirePermission("system_settings_update") explícito, incluso en el GET (mismo
   criterio que privacy-texts): no hace falta un permiso nuevo. Los /reorder se registran ANTES de /:id, si no Express
   matchea :id = "reorder". La lectura pública (GET /public/site) está más arriba, junto a /public/media. */
const SITE_PERMISSION = "system_settings_update";
router.get("/system-settings/site", verifyToken, requirePermission(SITE_PERMISSION), siteContentController.getAll);
router.put("/system-settings/site/blocks/:type", verifyToken, requirePermission(SITE_PERMISSION), siteContentController.updateBlock);
// Imagen de fondo de un servicio (FLOWS.md §90 Etapa 5): antes de las rutas genéricas /:id, como los /reorder.
router.post("/system-settings/site/services/:id/image", verifyToken, requirePermission(SITE_PERMISSION), upload.single("file"), siteContentController.services.uploadImage);
router.delete("/system-settings/site/services/:id/image", verifyToken, requirePermission(SITE_PERMISSION), siteContentController.services.removeImage);
// Clientes de la web (§90 Etapa 6): el listado real con su ficha web; no hay alta ni baja desde acá. /reorder antes de /:clientId.
router.get("/system-settings/site/clients", verifyToken, requirePermission(SITE_PERMISSION), siteContentController.clients.list);
router.put("/system-settings/site/clients/reorder", verifyToken, requirePermission(SITE_PERMISSION), siteContentController.clients.reorder);
router.put("/system-settings/site/clients/:clientId", verifyToken, requirePermission(SITE_PERMISSION), siteContentController.clients.update);
router.post("/system-settings/site/clients/:clientId/logo", verifyToken, requirePermission(SITE_PERMISSION), upload.single("file"), siteContentController.clients.uploadLogo);
router.delete("/system-settings/site/clients/:clientId/logo", verifyToken, requirePermission(SITE_PERMISSION), siteContentController.clients.removeLogo);
for (const resource of ["services", "links"]) {
  const handlers = siteContentController[resource];
  router.put(`/system-settings/site/${resource}/reorder`, verifyToken, requirePermission(SITE_PERMISSION), handlers.reorder);
  router.post(`/system-settings/site/${resource}`, verifyToken, requirePermission(SITE_PERMISSION), handlers.create);
  router.put(`/system-settings/site/${resource}/:id`, verifyToken, requirePermission(SITE_PERMISSION), handlers.update);
  router.delete(`/system-settings/site/${resource}/:id`, verifyToken, requirePermission(SITE_PERMISSION), handlers.destroy);
}
// GET sin authPermission, mismo motivo: precarga la cotización de entrega al otorgar/aprobar un
// préstamo en USD desde el form de préstamos.
router.get("/exchange-rates/current", verifyToken, exchangeRateController.getCurrent);
router.put("/loans/:id/mark-paid", verifyToken, authPermission, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), loanController.markAsPaid);
router.delete("/loans/:id", verifyToken, authPermission, loanController.delete);

/* PAGOS DE PRESTAMOS */
router.post("/loan-payments", verifyToken, authPermission, loanPaymentController.create);
router.delete("/loan-payments/:id", verifyToken, authPermission, loanPaymentController.delete);

/* RETROACTIVOS (RATE CHANGES) */
router.get("/rate-changes", verifyToken, authPermission, rateChangeController.getAll);
router.post("/rate-changes", verifyToken, authPermission, rateChangeController.create);
router.delete("/rate-changes/:id", verifyToken, authPermission, rateChangeController.delete);
router.post("/rate-changes/:id/preview", verifyToken, authPermission, rateChangeController.preview);

/* RESUMEN DE COSTOS */
router.get("/expense-summary/monthly", verifyToken, authPermission, expenseSummaryController.monthly);
router.get("/expense-summary/annual", verifyToken, authPermission, expenseSummaryController.annual);

/* CLIENT SUPERVISORS */
router.get("/client-supervisors", verifyToken, authPermission, clientSupervisorController.getAll);
router.get("/client-supervisors/:id", verifyToken, authPermission, clientSupervisorController.get);
router.post("/client-supervisors", verifyToken, authPermission, clientSupervisorController.create);
router.put("/client-supervisors/:id", verifyToken, authPermission, clientSupervisorController.update);
router.delete("/client-supervisors/:id", verifyToken, authPermission, clientSupervisorController.destroy);

/* VEHICLES */
router.get("/vehicles", verifyToken, authPermission, vehicleController.getAll);
router.get("/vehicles/:id", verifyToken, authPermission, vehicleController.get);
router.post("/vehicles", verifyToken, authPermission, vehicleController.create);
router.put("/vehicles/:id", verifyToken, authPermission, vehicleController.update);
router.put("/vehicles/:id/status", verifyToken, authPermission, vehicleController.changeStatus);
router.get("/vehicles/:id/status-history", verifyToken, authPermission, vehicleController.getStatusHistory);
router.delete("/vehicles/:id", verifyToken, authPermission, vehicleController.destroy);

/* TIPOS DE HERRAMIENTA (Pañol) */
router.get("/tool-types", verifyToken, authPermission, toolTypeController.getAll);
router.post("/tool-types", verifyToken, authPermission, toolTypeController.create);
router.put("/tool-types/:id", verifyToken, authPermission, toolTypeController.update);
router.delete("/tool-types/:id", verifyToken, authPermission, toolTypeController.destroy);

/* HERRAMIENTAS (Pañol) */
router.get("/tools", verifyToken, authPermission, toolController.getAll);
router.get("/tools/:id", verifyToken, authPermission, toolController.get);
router.get("/tools/:id/status-history", verifyToken, authPermission, toolController.getStatusHistory);
router.post("/tools", verifyToken, authPermission, toolController.create);
router.put("/tools/:id", verifyToken, authPermission, toolController.update);
router.put("/tools/:id/status", verifyToken, authPermission, toolController.changeStatus);
router.delete("/tools/:id", verifyToken, authPermission, toolController.destroy);

/* ASIGNACIONES DE HERRAMIENTAS/GRÚAS (Pañol) */
router.get("/asset-assignments", verifyToken, authPermission, assetAssignmentController.getAll);
router.post("/asset-assignments", verifyToken, authPermission, assetAssignmentController.create);
router.put("/asset-assignments/:id/deliver", verifyToken, authPermission, assetAssignmentController.deliver);
router.put("/asset-assignments/:id/return", verifyToken, authPermission, assetAssignmentController.returnAssignment);
router.delete("/asset-assignments/:id", verifyToken, authPermission, assetAssignmentController.destroy);

/* REMITOS / OCAs */
// Saca el precio de los materiales de las respuestas de /ocas a quien no tiene budget_prices_read (FLOWS.md §99).
router.use("/ocas", ocaMaterialsPriceMask);
router.get("/ocas", verifyToken, authPermission, ocaController.getAll);
router.get("/ocas/pending-entries", verifyToken, authPermission, ocaController.getPendingEntries);
router.get("/ocas/client-rate/:clientId", verifyToken, authPermission, ocaController.getClientRate);
router.get("/ocas/client-rate/:clientId/history", verifyToken, authPermission, ocaController.getClientRateHistory);
router.post("/ocas", verifyToken, authPermission, ocaController.create);
router.put("/ocas/:id/present", verifyToken, authPermission, ocaController.present);
router.put("/ocas/:id/approve", verifyToken, authPermission, upload.single("file"), ocaController.approve);
router.put("/ocas/:id/reject", verifyToken, authPermission, blockIfOcaBilled, ocaController.reject);
router.post("/ocas/:id/correct", verifyToken, authPermission, ocaController.correct);
router.put("/ocas/:id/annul", verifyToken, authPermission, blockIfOcaBilled, ocaController.annul);
router.put("/ocas/:id/lines", verifyToken, authPermission, blockIfOcaBilled, ocaController.updateLines);
router.put("/ocas/:id/add-entries", verifyToken, authPermission, blockIfOcaBilled, ocaController.addEntries);
router.put("/ocas/:id/remove-entries", verifyToken, authPermission, blockIfOcaBilled, ocaController.removeEntries);
router.post("/ocas/:id/lines", verifyToken, authPermission, blockIfOcaBilled, ocaController.addLine);
router.put("/ocas/:id/lines/:lineId/replace", verifyToken, authPermission, blockIfOcaBilled, ocaController.replaceLine);
router.delete("/ocas/:id/lines/:lineId", verifyToken, authPermission, blockIfOcaBilled, ocaController.removeLine);
router.post("/ocas/:id/materials", verifyToken, authPermission, ocaController.addMaterialItem);
router.delete("/ocas/:id/materials/:itemId", verifyToken, authPermission, ocaController.removeMaterialItem);
router.put("/ocas/:id/hourly-rate", verifyToken, authPermission, blockIfOcaBilled, ocaController.setHourlyRate);
router.put("/ocas/:id/materials-price", verifyToken, authPermission, blockIfOcaBilled, ocaController.setMaterialsPrice);
router.put("/ocas/:id/requires-budget", verifyToken, authPermission, ocaController.setRequiresBudget);
router.put("/ocas/:id/budget/present", verifyToken, authPermission, ocaController.presentBudget);
router.put("/ocas/:id/budget/approve", verifyToken, authPermission, ocaController.approveBudget);

/* PROJECT SUPERVISORS SYNC */
router.get("/projects/:id/supervisors", verifyToken, authPermission, projectController.getSupervisors);
router.put("/projects/:id/supervisors", verifyToken, authPermission, projectController.syncSupervisors);

module.exports = router;
