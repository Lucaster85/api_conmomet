const { sendServerError } = require("../helpers/httpErrors");
const { Op } = require("sequelize");
const db = require("../models");
const { userHasPermission } = require("../helpers");
const { recordAudit } = require("../services/auditLogService");
const { diffLines, isEmptyDiff } = require("../helpers/budgetAuditDiff");
const { describeMaterialLine } = require("../helpers/budgetAuditDescribe");
const { sumConsumedHoursByType, buildHourBuckets, getExcludedItemTypeIds, sumCountedHours } = require("../services/projectHoursService");
const { buildVehicleUsage } = require("../services/vehicleUsageService");
const { generateAdditionalCode, buildRubroHoursBreakdown, replaceProjectHourBudgets } = require("../services/projectFactory");
const { generateBudgetNumber, duplicateBudget } = require("../services/budgetFactory");
const { saveMaterialItems } = require("../services/budgetMaterialService");
const { plainToRichText } = require("../helpers/richText");
const {
  ADDITIONAL_STAGES, additionalStage,
  pickCurrentBudget, getCurrentAdditionalBudget, hasLiveBudget, syncAdditionalBudget,
} = require("../services/additionalBudgetService");
const {
  parseAssigneeIds, parseComment, validateAssignees, recordAssignment, notifyAssignment,
} = require("../services/additionalAssignmentService");

/**
 * Módulo Adicionales (/additionals): un adicional es un proyecto urgente (Project.is_additional)
 * que arranca YA —activo, listo para cargar horas— junto con su presupuesto en borrador, con o sin
 * proyecto padre. Desde acá se cargan los materiales (que viven en el presupuesto) y la
 * descripción. El margen y el precio al cliente NUNCA se devuelven ni se editan desde este módulo.
 * Ver FLOWS.md flujo 30.
 *
 * Todo lo que necesite "el presupuesto" del adicional lo resuelve con additionalBudgetService
 * (vigente = último no rechazado), nunca con project.budget.
 */

const PROJECT_STATUSES = ["draft", "active", "paused", "completed", "cancelled"];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Fecha de hoy en hora argentina (la base trabaja en -03:00), para el default de start_date.
const todayStr = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

const projectInclude = [
  { model: db.Client, as: "client", attributes: ["id", "razonSocial"] },
  { model: db.Plant, as: "plant", attributes: ["id", "name"] },
  { model: db.Project, as: "parent", attributes: ["id", "code", "name"] },
  // Gerencia a la que se le pidió cerrar el presupuesto (Notificar finalización, FLOWS.md §50).
  // Nunca va con `where`/`required`: recortaría el array a quien matcheó y escondería a los demás.
  { model: db.User, as: "budgetAssignees", attributes: ["id", "name", "lastname"], through: { attributes: [] } },
  {
    model: db.Budget, as: "budgets",
    // revision/last_edited_by/last_edited_at: control de concurrencia (ver FLOWS.md §35) —
    // sin esto en la whitelist, Sequelize nunca las trae, budgetSummary() las sirve undefined,
    // y el frontend termina mandando un PUT sin revision ("Falta revision.").
    attributes: ["id", "number", "status", "currency", "createdAt", "sent_at", "approved_at", "rejected_at", "rejection_reason", "revision", "last_edited_by", "last_edited_at"],
  },
];

const budgetSummary = (budget) => (budget ? {
  id: budget.id,
  number: budget.number,
  status: budget.status,
  currency: budget.currency,
  rejection_reason: budget.rejection_reason || null,
  rejected_at: budget.rejected_at || null,
  sent_at: budget.sent_at || null,
  approved_at: budget.approved_at || null,
  // Control de concurrencia (ver FLOWS.md §35): PUT /additionals/:id/materials la exige.
  revision: budget.revision,
} : null);

/**
 * Padre de un adicional: proyecto existente, no adicional, raíz, distinto de sí mismo y del mismo
 * cliente. Las horas ya cargadas pasan a consolidarse en el nuevo padre sin tocar nada más
 * (sumConsumedHours y el parte diario resuelven los hijos por parent_id).
 */
async function validateAdditionalParent(parentId, { additional, clientId }, transaction) {
  const parent = await db.Project.findByPk(parentId, { transaction });
  if (!parent) throw httpError(400, "El proyecto padre indicado no existe.");
  if (parent.is_additional) throw httpError(400, "Un adicional no puede ser el proyecto padre de otro adicional.");
  if (parent.parent_id) throw httpError(400, "El proyecto padre tiene que ser un proyecto raíz.");
  if (additional && parent.id === additional.id) throw httpError(400, "Un adicional no puede ser su propio padre.");
  const expectedClient = additional ? additional.client_id : clientId;
  if (expectedClient && parent.client_id !== Number(expectedClient)) {
    throw httpError(400, "El proyecto padre tiene que ser del mismo cliente que el adicional.");
  }
  return parent;
}

// Líneas de material del presupuesto, SIN margen ni precio al cliente. Sin material_costs_read
// tampoco se devuelve el costo.
async function loadMaterialItems(budgetId, user) {
  const canSeeCosts = userHasPermission(user, "material_costs_read");
  const items = await db.BudgetMaterialItem.findAll({
    where: { budget_id: budgetId },
    include: [
      { model: db.MaterialUnit, as: "materialUnit" },
      { model: db.Material, as: "material", attributes: ["id", "description"] },
      { model: db.Provider, as: "provider", paranoid: false, attributes: ["id", "razonSocial", "is_system"] },
    ],
    order: [["id", "ASC"]],
  });
  return items.map((item) => {
    const row = {
      id: item.id,
      material_id: item.material_id,
      provider_id: item.provider_id,
      provider: item.provider,
      description: item.description,
      quantity: item.quantity,
      material_unit_id: item.material_unit_id,
      materialUnit: item.materialUnit,
      material: item.material,
    };
    if (canSeeCosts) {
      row.material_cost_snapshot = item.material_cost_snapshot;
      row.material_cost_currency = item.material_cost_currency;
    }
    return row;
  });
}

const ASSIGN_PERMISSION_ERROR = "Solo se puede asignar a personas que puedan editar adicionales.";
const FINISH_PERMISSION_ERROR = "Solo se puede asignar a personas de gerencia (con permiso para enviar presupuestos).";
const toUserRef = (u) => (u ? { id: u.id, name: u.name, lastname: u.lastname } : null);

/**
 * Último evento de asignación (assigned/reassigned) de cada adicional, en UNA query para todo el
 * listado: es la `revision` de la tarjeta "Adicionales asignados a vos" del tablero (FLOWS.md §88).
 */
async function lastAssignmentsByProjectId(projectIds) {
  const result = new Map();
  if (projectIds.length === 0) return result;
  const ids = projectIds.map((id) => Number(id)).filter(Number.isInteger).join(",");
  const logs = await db.AdditionalAssignmentLog.findAll({
    where: {
      id: { [Op.in]: db.sequelize.literal(
        `(SELECT MAX(l.id) FROM AdditionalAssignmentLogs l WHERE l.event IN ('assigned', 'reassigned') AND l.project_id IN (${ids}) GROUP BY l.project_id)`
      ) },
    },
    include: [{ model: db.User, as: "changedByUser", attributes: ["id", "name", "lastname"] }],
  });
  for (const log of logs) {
    result.set(log.project_id, { id: log.id, at: log.changed_at, event: log.event, comment: log.comment, from: toUserRef(log.changedByUser) });
  }
  return result;
}

async function loadDetail(id, user, transaction) {
  const project = await db.Project.findOne({ where: { id, is_additional: true }, include: projectInclude, transaction });
  if (!project) return null;

  const data = project.toJSON();
  const budgets = data.budgets || [];
  delete data.budgets;

  const current = pickCurrentBudget(budgets);
  data.current_budget = budgetSummary(current);
  // Para que "volver" desde la ficha abra la pestaña donde está (FLOWS.md §96).
  data.stage = additionalStage(data.status, current?.status);
  data.current_budget_items = current ? await loadMaterialItems(current.id, user) : [];
  // El resto de los presupuestos del adicional (rechazados), del más nuevo al más viejo: queda
  // registro de qué versión rechazó el cliente y por qué.
  data.budget_history = budgets
    .filter((b) => !current || b.id !== current.id)
    .sort((a, b) => new Date(b.createdAt || b.created_at) - new Date(a.createdAt || a.created_at) || b.id - a.id)
    .map((b) => ({ ...budgetSummary(b), created_at: b.createdAt || b.created_at }));

  // Barras por rubro (empleados + manuales, FLOWS.md §56). Sin budgets_read se saca lo presupuestado
  // y queda solo lo consumido: mismo criterio que projectController.get, que no muestra las bolsas
  // a quien no puede ver el presupuesto. consumed_hours_own sale de las mismas bolsas.
  const bucketsMap = await buildHourBuckets([project.id]);
  const own = bucketsMap.get(project.id) || { hour_buckets: [], budgeted_hours_total: 0, consumed_hours_total: 0, consumed_hours_manual_total: 0 };
  const canSeeBudget = userHasPermission(user, "budgets_read");
  data.hour_buckets = canSeeBudget ? own.hour_buckets : own.hour_buckets.map(({ budgeted_hours, ...rest }) => rest);
  data.consumed_hours_own = own.consumed_hours_total;
  data.consumed_hours_manual_own = own.consumed_hours_manual_total;
  data.vehicle_usage_own = (await buildVehicleUsage(project.id)).vehicle_usage_own;
  return data;
}

async function respondWithDetail(res, status, id, user) {
  const data = await loadDetail(id, user);
  return res.status(status).json({ data });
}

module.exports = {
  getAll: async (req, res) => {
    try {
      const { client_id, status, has_parent, q, pending_budget_for_me, assigned_to_me, include_closed, tab } = req.query;
      if (tab !== undefined && !ADDITIONAL_STAGES.includes(tab)) {
        return res.status(400).json({ error: "Pestaña inválida." });
      }
      const where = { is_additional: true };
      if (client_id) where.client_id = client_id;
      // Con `tab` (FLOWS.md §96) no se filtra por estado acá: la etapa depende también del presupuesto
      // vigente y los contadores necesitan todas las filas. `status`/`include_closed` se ignoran.
      if (tab) { /* sin filtro de estado */ }
      else if (status) where.status = status;
      // "Adicionales para presupuestar" (tablero) pide puntualmente los completados — no es el
      // listado general, así que no hereda el "ocultar terminados" por defecto.
      else if (pending_budget_for_me === "true") where.status = "completed";
      else if (include_closed !== "true") where.status = { [Op.notIn]: ["completed", "cancelled"] };
      if (has_parent === "true") where.parent_id = { [Op.ne]: null };
      if (has_parent === "false") where.parent_id = null;
      if (q) where[Op.or] = [{ name: { [Op.like]: `%${q}%` } }, { code: { [Op.like]: `%${q}%` } }];

      const projects = await db.Project.findAll({ where, include: projectInclude, order: [["created_at", "DESC"]] });
      // Una sola query de horas para todo el listado (sin N+1).
      const hoursMap = await sumConsumedHoursByType(projects.map((p) => p.id));
      const excludedTypeIds = await getExcludedItemTypeIds(); // los rubros que no suman al total de horas (FLOWS.md §101) tampoco entran acá
      const lastAssignments = await lastAssignmentsByProjectId(projects.map((p) => p.id));

      let data = projects.map((project) => {
        const row = project.toJSON();
        const budgets = row.budgets || [];
        delete row.budgets;
        row.current_budget = budgetSummary(pickCurrentBudget(budgets));
        row.stage = additionalStage(row.status, row.current_budget?.status);
        row.consumed_hours_own = sumCountedHours(hoursMap.get(project.id), excludedTypeIds);
        row.last_assignment = lastAssignments.get(project.id) || null;
        return row;
      });

      // Tarjeta del tablero "Adicionales para presupuestar": completado, el usuario es uno de los
      // responsables y el presupuesto vigente todavía está en borrador. Va en memoria (no en el
      // where) por lo mismo que el resto del listado: el vigente se resuelve con pickCurrentBudget.
      if (pending_budget_for_me === "true") {
        data = data.filter((row) => row.status === "completed"
          && (row.budgetAssignees || []).some((u) => u.id === req.user.id)
          && row.current_budget?.status === "draft");
      }
      // Tarjeta "Adicionales asignados a vos" y filtro "Asignados a mí" (FLOWS.md §88): en curso y el
      // usuario es responsable. En memoria, para no recortar el array de responsables. Con `tab` solo
      // filtra por responsable: la etapa la decide la pestaña.
      if (assigned_to_me === "true") {
        data = data.filter((row) => (tab || row.stage === "active")
          && (row.budgetAssignees || []).some((u) => u.id === req.user.id));
      }
      if (!tab) return res.status(200).json({ data });

      // Los contadores respetan los demás filtros (cliente, padre, búsqueda, asignados a mí).
      const counts = Object.fromEntries(ADDITIONAL_STAGES.map((stage) => [stage, 0]));
      data.forEach((row) => { counts[row.stage] += 1; });
      return res.status(200).json({ data: data.filter((row) => row.stage === tab), counts });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  get: async (req, res) => {
    try {
      const data = await loadDetail(req.params.id, req.user);
      if (!data) return res.status(404).json({ error: "Adicional no encontrado." });
      return res.status(200).json({ data });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Listas MÍNIMAS de clientes y plantas para el alta/edición, para que alcance con additionals_*
  // sin clients_read/plants_read — solo id y nombre, no los datos completos del cliente.
  catalogClients: async (req, res) => {
    try {
      const clients = await db.Client.findAll({ where: { is_active: true }, attributes: ["id", "razonSocial"], order: [["razonSocial", "ASC"]] });
      return res.status(200).json({ data: clients });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  catalogPlants: async (req, res) => {
    try {
      const plants = await db.Plant.findAll({ attributes: ["id", "name", "client_id"], order: [["name", "ASC"]] });
      return res.status(200).json({ data: plants });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Proyectos que pueden ser padre de un adicional del cliente: raíces que no son adicionales.
  parentOptions: async (req, res) => {
    try {
      const { client_id } = req.query;
      if (!client_id) return res.status(200).json({ data: [] });
      const projects = await db.Project.findAll({
        where: { client_id, is_additional: false, parent_id: null },
        attributes: ["id", "code", "name", "client_id", "plant_id"],
        include: [{ model: db.Plant, as: "plant", attributes: ["id", "name"] }],
        order: [["code", "DESC"]],
      });
      return res.status(200).json({ data: projects });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Crea, en una sola transacción, el proyecto (activo, listo para cargar horas) y su presupuesto
  // en borrador (sin líneas).
  create: async (req, res) => {
    const { name, client_id, plant_id, parent_id, description, start_date, currency } = req.body;
    const trimmedName = (name || "").toString().trim();
    if (!trimmedName) return res.status(400).json({ error: "El nombre es obligatorio." });
    if (trimmedName.length > 150) return res.status(400).json({ error: "El nombre no puede superar los 150 caracteres." });
    if (!parent_id && !client_id) return res.status(400).json({ error: "El cliente es obligatorio." });
    if (currency && !["ARS", "USD"].includes(currency)) return res.status(400).json({ error: "La moneda debe ser ARS o USD." });

    // Asignación opcional al crear (FLOWS.md §88): mismo evento `assigned` que PUT /:id/assign, dentro
    // de la transacción del alta.
    const assigneeIds = parseAssigneeIds(req.body.assignee_ids);
    // El alta pide additionals_write; asignar, additionals_update (el mismo que PUT /:id/assign).
    if (assigneeIds.length > 0 && !userHasPermission(req.user, "additionals_update")) {
      return res.status(403).json({ error: "No tenés permiso para asignar adicionales." });
    }
    let assignmentComment;
    try {
      assignmentComment = parseComment(req.body.assignment_comment);
    } catch (error) {
      return res.status(error.status).json({ error: error.message });
    }

    const transaction = await db.sequelize.transaction();
    try {
      let clientId = client_id;
      let plantId = plant_id || null;
      let parent = null;

      if (parent_id) {
        parent = await validateAdditionalParent(parent_id, {}, transaction);
        // Cliente y planta se fuerzan desde el padre (nunca de lo que mande el body), igual que
        // resolveProjectLinkage en presupuestos.
        clientId = parent.client_id;
        plantId = parent.plant_id || null;
      } else {
        const client = await db.Client.findByPk(client_id, { transaction });
        if (!client) throw httpError(400, "Cliente no encontrado.");
        if (plantId) {
          const plant = await db.Plant.findByPk(plantId, { transaction });
          if (!plant) throw httpError(400, "Planta no encontrada.");
          if (plant.client_id && plant.client_id !== Number(clientId)) throw httpError(400, "La planta no pertenece al cliente seleccionado.");
        }
      }

      const startDate = start_date || todayStr();
      const project = await db.Project.create({
        name: trimmedName,
        code: await generateAdditionalCode(transaction),
        client_id: clientId,
        plant_id: plantId,
        parent_id: parent ? parent.id : null,
        is_additional: true,
        description: description || null,
        status: "active",
        start_date: startDate,
      }, { transaction });

      await db.Budget.create({
        number: await generateBudgetNumber(transaction),
        title: trimmedName,
        // El proyecto guarda texto plano; el presupuesto, HTML (FLOWS.md §110).
        description: plainToRichText(description),
        client_id: clientId,
        plant_id: plantId,
        currency: currency || "ARS",
        project_id: project.id,
        start_date: startDate,
        validity_days: 15,
        status: "draft",
        created_by: req.user.id,
      }, { transaction });

      const assignment = assigneeIds.length > 0 ? {
        project,
        event: "assigned",
        comment: assignmentComment,
        recipientIds: await validateAssignees(assigneeIds, "additionals_update", ASSIGN_PERMISSION_ERROR, transaction),
        userId: req.user.id,
      } : null;
      if (assignment) await recordAssignment(assignment, transaction);

      await transaction.commit();
      if (assignment) notifyAssignment(assignment);
      return respondWithDetail(res, 201, project.id, req.user);
    } catch (error) {
      await transaction.rollback();
      return (error.status ? res.status(error.status).json({ error: error.message }) : sendServerError(res, error));
    }
  },

  update: async (req, res) => {
    const transaction = await db.sequelize.transaction();
    try {
      const project = await db.Project.findOne({ where: { id: req.params.id, is_additional: true }, transaction });
      if (!project) {
        await transaction.rollback();
        return res.status(404).json({ error: "Adicional no encontrado." });
      }

      const { name, description, plant_id, parent_id, status, start_date, end_date } = req.body;
      const changes = {};

      if (name !== undefined) {
        const trimmed = (name || "").toString().trim();
        if (!trimmed) throw httpError(400, "El nombre es obligatorio.");
        if (trimmed.length > 150) throw httpError(400, "El nombre no puede superar los 150 caracteres.");
        changes.name = trimmed;
      }
      if (description !== undefined) changes.description = description || null;
      if (status !== undefined) {
        if (!PROJECT_STATUSES.includes(status)) throw httpError(400, "Estado inválido.");
        changes.status = status;
      }
      if (start_date !== undefined) changes.start_date = start_date || null;
      if (end_date !== undefined) changes.end_date = end_date || null;

      if (plant_id !== undefined) {
        if (plant_id) {
          const plant = await db.Plant.findByPk(plant_id, { transaction });
          if (!plant) throw httpError(400, "Planta no encontrada.");
          if (plant.client_id && plant.client_id !== project.client_id) throw httpError(400, "La planta no pertenece al cliente del adicional.");
        }
        changes.plant_id = plant_id || null;
      }

      // Padre: se puede asignar, cambiar o quitar (null) en cualquier momento. El código del
      // adicional NO cambia. Al asignar un padre con planta, la planta pasa a ser la del padre.
      if (parent_id !== undefined) {
        if (parent_id) {
          const parent = await validateAdditionalParent(parent_id, { additional: project }, transaction);
          changes.parent_id = parent.id;
          if (parent.plant_id) changes.plant_id = parent.plant_id;
        } else {
          changes.parent_id = null;
        }
      }

      await project.update(changes, { transaction });
      // Mientras el presupuesto esté en borrador, nombre/descripción/planta se copian a él.
      await syncAdditionalBudget(project, transaction);

      await transaction.commit();
      return respondWithDetail(res, 200, project.id, req.user);
    } catch (error) {
      await transaction.rollback();
      return (error.status ? res.status(error.status).json({ error: error.message }) : sendServerError(res, error));
    }
  },

  // "Notificar finalización" (FLOWS.md §50): el adicional pasa a Completado (lo que ya bloquea la
  // carga de horas, timeEntryController) y se le avisa a gerencia que tiene que cerrar el
  // presupuesto. Va por PUT para que el resolver de rutas lo mapee a additionals_update.
  //
  // Se puede volver a llamar sobre un adicional ya completado: es el caso de quien lo pasó a
  // Completado desde la edición (que no avisa a nadie) o de quien quiere cambiar los responsables.
  // El set se REEMPLAZA, no se mergea, igual que los responsables del PC.
  //
  // Deja un evento `finished` (con comentario opcional) en la bitácora de asignaciones (§88).
  finish: async (req, res) => {
    const assigneeIds = parseAssigneeIds(req.body.assignee_ids);
    if (assigneeIds.length === 0) return res.status(400).json({ error: "Elegí al menos una persona de gerencia." });
    let comment;
    try {
      comment = parseComment(req.body.comment);
    } catch (error) {
      return res.status(error.status).json({ error: error.message });
    }

    const transaction = await db.sequelize.transaction();
    try {
      const project = await db.Project.findOne({ where: { id: req.params.id, is_additional: true }, transaction });
      if (!project) {
        await transaction.rollback();
        return res.status(404).json({ error: "Adicional no encontrado." });
      }
      if (project.status === "cancelled") throw httpError(400, "El adicional está cancelado.");

      // Solo gerencia (budgets_send): es quien puede cargar los márgenes y enviar el presupuesto.
      const validIds = await validateAssignees(assigneeIds, "budgets_send", FINISH_PERMISSION_ERROR, transaction);

      // Con el presupuesto ya enviado no hay nada que presupuestar.
      const budget = await getCurrentAdditionalBudget(project.id, transaction);
      if (!budget || budget.status !== "draft") {
        throw httpError(409, "El presupuesto del adicional ya salió de borrador: no hay nada para presupuestar.");
      }

      const previousStatus = project.status;
      await project.update({
        status: "completed",
        end_date: project.end_date || todayStr(),
        finish_notified_at: new Date(),
        finish_notified_by: req.user.id,
      }, { transaction });
      const assignment = { project, event: "finished", comment, recipientIds: validIds, userId: req.user.id };
      await recordAssignment(assignment, transaction);

      if (previousStatus !== "completed") {
        await recordAudit({
          entityType: "Project",
          entityId: project.id,
          action: "update",
          fieldChanged: "status",
          previousValue: previousStatus,
          newValue: "completed",
          notes: "Finalización notificada a gerencia",
          userId: req.user.id,
        }, transaction);
      }

      await transaction.commit();

      // Después del commit y sin romper nada: el estado ya se guardó (igual que notifyBudgetSent).
      notifyAssignment(assignment);

      return respondWithDetail(res, 200, project.id, req.user);
    } catch (error) {
      await transaction.rollback();
      return (error.status ? res.status(error.status).json({ error: error.message }) : sendServerError(res, error));
    }
  },

  // Asignar / reasignar responsables (FLOWS.md §88). Va por PUT para que authPermission lo resuelva a
  // additionals_update: sin permiso nuevo. Se puede asignar a quien tenga additionals_update (o
  // admin_granted), así el responsable se la puede pasar a otro. El set se REEMPLAZA, como en la PC.
  assign: async (req, res) => {
    const assigneeIds = parseAssigneeIds(req.body.assignee_ids);
    if (assigneeIds.length === 0) return res.status(400).json({ error: "Elegí al menos un responsable." });
    let comment;
    try {
      comment = parseComment(req.body.comment);
    } catch (error) {
      return res.status(error.status).json({ error: error.message });
    }

    const transaction = await db.sequelize.transaction();
    try {
      const project = await db.Project.findOne({ where: { id: req.params.id, is_additional: true }, transaction });
      if (!project) {
        await transaction.rollback();
        return res.status(404).json({ error: "Adicional no encontrado." });
      }
      if (project.status === "cancelled") throw httpError(400, "El adicional está cancelado.");
      // Completado: los responsables son gerencia para cerrar el presupuesto; la salida es volver a
      // "Notificar finalización" (o reabrirlo cambiando el estado desde la edición).
      if (project.status === "completed") {
        throw httpError(400, "El adicional está completado: para cambiar a quién se le pidió el presupuesto usá «Notificar finalización».");
      }

      const recipientIds = await validateAssignees(assigneeIds, "additionals_update", ASSIGN_PERMISSION_ERROR, transaction);
      const hadAssignees = (await project.countBudgetAssignees({ transaction })) > 0;
      const assignment = {
        project, event: hadAssignees ? "reassigned" : "assigned", comment, recipientIds, userId: req.user.id,
      };
      await recordAssignment(assignment, transaction);

      await transaction.commit();
      notifyAssignment(assignment);
      return respondWithDetail(res, 200, project.id, req.user);
    } catch (error) {
      await transaction.rollback();
      return (error.status ? res.status(error.status).json({ error: error.message }) : sendServerError(res, error));
    }
  },

  // Bitácora del adicional (FLOWS.md §88), mismo formato que GET /quote-requests/:id/history: eventos de
  // AdditionalAssignmentLogs + eventos SINTETIZADOS de todos sus presupuestos (sent_at/approved_at/
  // rejected_at). Mismo límite aceptado que en la PC: un reenvío pisa sent_at. additionals_read.
  history: async (req, res) => {
    try {
      const project = await db.Project.findOne({ where: { id: req.params.id, is_additional: true }, attributes: ["id"] });
      if (!project) return res.status(404).json({ error: "Adicional no encontrado." });

      const logs = await db.AdditionalAssignmentLog.findAll({
        where: { project_id: project.id },
        include: [
          { model: db.User, as: "changedByUser", attributes: ["id", "name", "lastname"] },
          { model: db.User, as: "recipients", attributes: ["id", "name", "lastname"], through: { attributes: [] } },
        ],
      });
      const budgets = await db.Budget.findAll({
        where: { project_id: project.id },
        attributes: ["id", "number", "status", "sent_at", "approved_at", "rejected_at", "rejection_reason"],
        include: [{ model: db.User, as: "approvedBy", attributes: ["id", "name", "lastname"] }],
      });

      const entries = logs.map((log) => ({
        id: `assignment-${log.id}`,
        source: "additional",
        event: log.event,
        at: log.changed_at,
        actor: toUserRef(log.changedByUser),
        recipients: (log.recipients || []).map(toUserRef),
        comment: log.comment,
        budget: null,
      }));
      for (const budget of budgets) {
        const budgetRef = { id: budget.id, number: budget.number };
        const base = { source: "budget", recipients: [], budget: budgetRef };
        if (budget.sent_at) entries.push({ ...base, id: `budget-${budget.id}-sent`, event: "budget_sent", at: budget.sent_at, actor: null, comment: null });
        if (budget.approved_at) entries.push({ ...base, id: `budget-${budget.id}-approved`, event: "budget_approved", at: budget.approved_at, actor: toUserRef(budget.approvedBy), comment: null });
        if (budget.rejected_at) entries.push({ ...base, id: `budget-${budget.id}-rejected`, event: "budget_rejected", at: budget.rejected_at, actor: null, comment: budget.rejection_reason });
      }
      // Desc por fecha; a igual fecha, el log más nuevo primero (ids crecientes).
      entries.sort((a, b) => new Date(b.at) - new Date(a.at) || String(b.id).localeCompare(String(a.id), undefined, { numeric: true }));

      return res.status(200).json({ data: entries });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // Materiales del presupuesto VIGENTE, solo mientras esté en borrador. No se ve ni se toca el
  // margen: las líneas existentes lo conservan (el que haya cargado después el área comercial
  // desde Presupuestos) y las nuevas nacen con margen 0.
  updateMaterials: async (req, res) => {
    const { items, revision } = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: "Se esperaba una lista de materiales." });

    const transaction = await db.sequelize.transaction();
    try {
      const project = await db.Project.findOne({ where: { id: req.params.id, is_additional: true }, transaction });
      if (!project) {
        await transaction.rollback();
        return res.status(404).json({ error: "Adicional no encontrado." });
      }

      // lock: segundo camino de escritura sobre las mismas líneas que PUT /budgets/:id — sin
      // esto, dos guardados simultáneos (uno desde Presupuestos y otro desde el Adicional)
      // pueden pisarse igual que antes de la Etapa 1 (ver FLOWS.md §35).
      const budget = await getCurrentAdditionalBudget(project.id, transaction, { lock: transaction.LOCK.UPDATE });
      if (!budget) throw httpError(404, "El adicional no tiene presupuesto.");

      // Candado de edición (ver FLOWS.md §35): esta pantalla no lo adquiere (no tiene su
      // propio heartbeat todavía — queda pendiente), pero sí lo respeta: si alguien está
      // editando este presupuesto desde Presupuestos ahora mismo, se rechaza acá también, en
      // vez de guardar y pisar a quien lo tiene abierto.
      const lockHolder = await db.EditSession.findOne({ where: { entity_type: "Budget", entity_id: budget.id }, transaction });
      if (lockHolder) {
        const holder = await db.User.findByPk(lockHolder.user_id, { attributes: ["id", "name", "lastname"] });
        const holderName = holder ? `${holder.name} ${holder.lastname}` : "Otro usuario";
        const err = new Error(`${holderName} tiene este presupuesto en edición ahora mismo, desde Presupuestos. Esperá a que termine para guardar los materiales.`);
        err.status = 409;
        err.payload = { error: "budget_locked", message: err.message, locked_by: holder ? { user_id: holder.id, name: holder.name, lastname: holder.lastname } : null };
        throw err;
      }

      if (revision === undefined || revision === null) throw httpError(400, "Falta revision.");
      if (Number(revision) !== budget.revision) {
        const lastEditor = budget.last_edited_by ? await db.User.findByPk(budget.last_edited_by, { attributes: ["id", "name", "lastname"] }) : null;
        const editorName = lastEditor ? `${lastEditor.name} ${lastEditor.lastname}` : "Otro usuario";
        const err = new Error(`${editorName} guardó cambios en este presupuesto mientras lo editabas. Tus cambios no se guardaron.`);
        err.status = 409;
        err.payload = { error: "budget_stale", message: err.message, current_revision: budget.revision, last_edited_by: lastEditor, last_edited_at: budget.last_edited_at };
        throw err;
      }

      if (budget.status !== "draft") {
        throw httpError(409, "El presupuesto del adicional ya fue enviado: los materiales quedan en solo lectura.");
      }

      // Cada línea tiene que estar vinculada al catálogo (sin costo real no hay presupuesto).
      const materialIds = [...new Set(items.map((i) => i && i.material_id).filter(Boolean))];
      const materials = await db.Material.findAll({ where: { id: materialIds }, transaction });
      const materialById = new Map(materials.map((m) => [m.id, m]));
      const prepared = items.map((item, idx) => {
        const material = item && materialById.get(Number(item.material_id));
        if (!material) throw httpError(400, `La línea ${idx + 1} no tiene un material del catálogo.`);
        return {
          ...item,
          material_id: material.id,
          description: item.description || material.description,
          material_unit_id: item.material_unit_id || material.material_unit_id,
          // Aunque llegue, el margen no se usa (preserveMargins).
          margin_percent: undefined,
        };
      });

      // Con include para el historial (ver helpers/budgetAuditDescribe.js) — mismo criterio
      // que budgetController.js#update.
      const materialIncludes = [
        { model: db.MaterialUnit, as: "materialUnit" },
        { model: db.Provider, as: "provider", paranoid: false },
      ];
      const previousMaterialItems = await db.BudgetMaterialItem.findAll({ where: { budget_id: budget.id }, include: materialIncludes, transaction });

      await saveMaterialItems(budget, prepared, req.user, transaction, { preserveMargins: true });
      await budget.update({ revision: budget.revision + 1, last_edited_by: req.user.id, last_edited_at: new Date() }, { transaction });

      const newMaterialItems = await db.BudgetMaterialItem.findAll({ where: { budget_id: budget.id }, include: materialIncludes, transaction });
      const materialDiff = diffLines(previousMaterialItems, newMaterialItems, describeMaterialLine);
      if (!isEmptyDiff(materialDiff)) {
        await recordAudit({
          entityType: "Budget",
          entityId: budget.id,
          action: "update",
          fieldChanged: "material_items",
          context: { revision: budget.revision, ...materialDiff },
          userId: req.user?.id,
        }, transaction);
      }

      await transaction.commit();
      return res.status(200).json({ data: await loadMaterialItems(budget.id, req.user) });
    } catch (error) {
      await transaction.rollback();
      // error.payload (409 de budget_stale, ver arriba) trae current_revision/last_edited_by —
      // perderlo acá dejaría al frontend sin con qué armar el diálogo de conflicto.
      return error.status ? res.status(error.status).json(error.payload || { error: error.message }) : sendServerError(res, error);
    }
  },

  // "Nuevo presupuesto": duplica el presupuesto RECHAZADO como borrador nuevo vinculado al mismo
  // adicional, con sus materiales y mano de obra como punto de partida. Un solo presupuesto vivo
  // a la vez. (Reabrir el rechazado a borrador se descartó: perdería la versión rechazada.)
  newBudget: async (req, res) => {
    const transaction = await db.sequelize.transaction();
    try {
      const project = await db.Project.findOne({ where: { id: req.params.id, is_additional: true }, transaction });
      if (!project) {
        await transaction.rollback();
        return res.status(404).json({ error: "Adicional no encontrado." });
      }

      if (await hasLiveBudget(project.id, transaction)) throw httpError(400, "El adicional ya tiene un presupuesto en curso.");
      const current = await getCurrentAdditionalBudget(project.id, transaction, {
        include: [
          { model: db.BudgetLaborLine, as: "laborLines" },
          { model: db.BudgetMaterialItem, as: "materialItems" },
        ],
      });
      if (!current || current.status !== "rejected") throw httpError(400, "Solo se puede crear un presupuesto nuevo a partir de uno rechazado.");

      // Título y descripción vienen del proyecto (la fuente actual), no del rechazado.
      const copy = await duplicateBudget(current, {
        title: project.name,
        description: plainToRichText(project.description),
        project_id: project.id,
      }, req.user, transaction);
      await copy.update({ plant_id: project.plant_id || null }, { transaction });

      // Si el nuevo presupuesto trae mano de obra, se resincronizan las bolsas de horas del
      // proyecto, igual que en budgets create/update.
      if (current.laborLines.length > 0) {
        const rubroBreakdown = await buildRubroHoursBreakdown(copy.id, transaction);
        await replaceProjectHourBudgets(project.id, rubroBreakdown, transaction);
      }

      await transaction.commit();
      return respondWithDetail(res, 201, project.id, req.user);
    } catch (error) {
      await transaction.rollback();
      return (error.status ? res.status(error.status).json({ error: error.message }) : sendServerError(res, error));
    }
  },

  // Misma regla que projectController.destroy (bloquea si hay horas cargadas) y, además, bloquea
  // si algún presupuesto ya salió de borrador. Si pasa, se eliminan el proyecto y su presupuesto.
  destroy: async (req, res) => {
    const transaction = await db.sequelize.transaction();
    try {
      const project = await db.Project.findOne({ where: { id: req.params.id, is_additional: true }, transaction });
      if (!project) {
        await transaction.rollback();
        return res.status(404).json({ error: "Adicional no encontrado." });
      }

      const entryCount = await db.TimeEntry.count({
        where: { project_id: project.id, status: { [Op.in]: ["pending", "approved"] } },
        transaction,
      });
      // Las horas manuales activas (FLOWS.md §56) también son horas cargadas: bloquean igual.
      const manualCount = await db.ProjectManualHour.count({
        where: { project_id: project.id, status: "active" },
        transaction,
      });
      if (entryCount > 0 || manualCount > 0) {
        const parts = [];
        if (entryCount > 0) parts.push(`${entryCount} registro(s) de horas`);
        if (manualCount > 0) parts.push(`${manualCount} carga(s) de horas manuales`);
        throw httpError(400, `No se puede eliminar un adicional con ${parts.join(" y ")}. Cambie su estado a "cancelado" en su lugar.`);
      }

      const budgets = await db.Budget.findAll({ where: { project_id: project.id }, attributes: ["id", "status"], transaction });
      if (budgets.some((b) => b.status !== "draft")) {
        throw httpError(400, "No se puede eliminar: el presupuesto del adicional ya fue enviado. Cambie el estado del adicional a \"cancelado\" en su lugar.");
      }

      await db.Budget.destroy({ where: { id: budgets.map((b) => b.id) }, transaction });
      await project.destroy({ transaction });

      await transaction.commit();
      return res.status(200).json({ message: "Adicional eliminado." });
    } catch (error) {
      await transaction.rollback();
      return (error.status ? res.status(error.status).json({ error: error.message }) : sendServerError(res, error));
    }
  },
};
