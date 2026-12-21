const { sendServerError } = require("../helpers/httpErrors");
const db = require("../models");
const { recordAudit } = require("../services/auditLogService");
const { generateKey } = require("../services/adjustmentTypeService");

/**
 * Catálogo de tipos de actualización (FLOWS.md §109). GET: cualquier usuario autenticado (lo usan el formulario de la OC, el diálogo de ajuste y los
 * listados). POST y PUT: system_settings_update. No hay DELETE: un tipo se desactiva, y los registros que ya lo usan lo siguen mostrando.
 */

const NAME_MAX = 80;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const sendError = (res, error) => (error.status ? res.status(error.status).json({ error: error.message }) : sendServerError(res, error));
const serialize = (t) => ({ id: t.id, key: t.key, name: t.name, active: !!t.active, is_system: !!t.is_system, sort_order: t.sort_order });
const isTrue = (v) => v === true || v === "true" || v === "1" || v === 1;

function parseName(raw) {
  const name = String(raw === undefined || raw === null ? "" : raw).trim();
  if (!name) throw fail("El nombre es obligatorio.");
  if (name.length > NAME_MAX) throw fail(`El nombre admite hasta ${NAME_MAX} caracteres.`);
  return name;
}

function parseSortOrder(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 9999) throw fail("El orden tiene que ser un número entero entre 0 y 9999.");
  return n;
}

// Dos tipos no pueden llamarse igual (sin distinguir mayúsculas ni tildes: el collation de MySQL ya lo hace).
async function assertUniqueName(name, excludeId = null) {
  const all = await db.AdjustmentType.findAll({ attributes: ["id", "name"] });
  const norm = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (all.some((t) => t.id !== excludeId && norm(t.name) === norm(name))) throw fail(`Ya hay un tipo de actualización llamado "${name}".`, 409);
}

module.exports = {
  // GET /adjustment-types[?include_inactive=1]
  list: async (req, res) => {
    try {
      const where = isTrue(req.query.include_inactive) ? {} : { active: true };
      const rows = await db.AdjustmentType.findAll({ where, order: [["sort_order", "ASC"], ["name", "ASC"], ["id", "ASC"]] });
      return res.status(200).json({ data: rows.map(serialize) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  // POST /adjustment-types — { name, sort_order? }. La clave sale del nombre y no se edita después.
  create: async (req, res) => {
    try {
      const name = parseName(req.body.name);
      await assertUniqueName(name);
      const created = await db.sequelize.transaction(async (transaction) => {
        const max = await db.AdjustmentType.max("sort_order", { transaction });
        const sortOrder = req.body.sort_order === undefined || req.body.sort_order === "" || req.body.sort_order === null ? (Number(max) || 0) + 1 : parseSortOrder(req.body.sort_order);
        const key = await generateKey(name, { transaction });
        const type = await db.AdjustmentType.create({ key, name, active: true, is_system: false, sort_order: sortOrder }, { transaction });
        await recordAudit({ entityType: "AdjustmentType", entityId: type.id, action: "create", context: { key: type.key, name: type.name }, userId: req.user.id }, transaction);
        return type;
      });
      return res.status(201).json({ data: serialize(created) });
    } catch (error) {
      return sendError(res, error);
    }
  },

  // PUT /adjustment-types/:id — { name?, sort_order?, active? }. La clave no se toca. Los del sistema no se desactivan.
  update: async (req, res) => {
    try {
      const type = await db.AdjustmentType.findByPk(req.params.id);
      if (!type) throw fail("Tipo de actualización no encontrado.", 404);

      const changes = {};
      if (req.body.name !== undefined) changes.name = parseName(req.body.name);
      if (req.body.sort_order !== undefined) changes.sort_order = parseSortOrder(req.body.sort_order);
      if (req.body.active !== undefined) {
        const active = isTrue(req.body.active);
        if (!active && type.is_system) throw fail(`"${type.name}" es un tipo del sistema: no se puede desactivar.`, 409);
        changes.active = active;
      }
      if (changes.name !== undefined) await assertUniqueName(changes.name, type.id);

      await db.sequelize.transaction(async (transaction) => {
        const before = type.toJSON();
        await type.update(changes, { transaction });
        for (const field of Object.keys(changes)) {
          if (String(before[field]) === String(type[field])) continue;
          await recordAudit({
            entityType: "AdjustmentType", entityId: type.id, action: "update", fieldChanged: field, previousValue: before[field], newValue: type[field],
            context: { key: type.key }, userId: req.user.id,
          }, transaction);
        }
      });
      return res.status(200).json({ data: serialize(type) });
    } catch (error) {
      return sendError(res, error);
    }
  },
};
