const { sendServerError } = require("../helpers/httpErrors");
const db = require("../models");

const UNIT_TYPES = ["hours", "units", "days"];
// Un rubro por días se carga y se cotiza en días (cada día = 9 hs en la bolsa del proyecto).
const defaultLabel = (unitType) => (unitType === "days" ? "días" : "hs");

module.exports = {
  getAll: async (req, res) => {
    try {
      const { is_active } = req.query;
      const where = {};
      if (is_active !== undefined) where.is_active = is_active === "true";

      const items = await db.BudgetItemType.findAll({
        where,
        order: [["display_order", "ASC"], ["name", "ASC"]],
      });
      return res.status(200).json({ data: items });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  create: async (req, res) => {
    try {
      const { name, unit_type, unit_label, display_order, is_active, counts_in_project_total } = req.body;
      if (!name || !unit_type) {
        return res.status(400).json({ error: "Nombre y tipo de unidad son obligatorios." });
      }
      if (!UNIT_TYPES.includes(unit_type)) {
        return res.status(400).json({ error: "El tipo de unidad debe ser horas, unidades o días." });
      }
      const item = await db.BudgetItemType.create({
        name,
        unit_type,
        unit_label: unit_label || defaultLabel(unit_type),
        display_order: display_order || 0,
        is_active: is_active !== undefined ? is_active : true,
        counts_in_project_total: counts_in_project_total !== undefined ? !!counts_in_project_total : true,
      });
      return res.status(201).json({ data: item });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  update: async (req, res) => {
    try {
      const item = await db.BudgetItemType.findByPk(req.params.id);
      if (!item) return res.status(404).json({ error: "Rubro de presupuesto no encontrado." });

      const { name, unit_type, unit_label, display_order, is_active, counts_in_project_total } = req.body;
      if (unit_type !== undefined && !UNIT_TYPES.includes(unit_type)) {
        return res.status(400).json({ error: "El tipo de unidad debe ser horas, unidades o días." });
      }
      // Al pasar a "días" sin etiqueta propia, el "hs" por defecto deja de tener sentido.
      const labelOnTypeChange = unit_type === "days" && item.unit_label === "hs" ? defaultLabel(unit_type) : item.unit_label;
      await item.update({
        name: name !== undefined ? name : item.name,
        unit_type: unit_type !== undefined ? unit_type : item.unit_type,
        unit_label: unit_label !== undefined ? unit_label : labelOnTypeChange,
        display_order: display_order !== undefined ? display_order : item.display_order,
        is_active: is_active !== undefined ? is_active : item.is_active,
        counts_in_project_total: counts_in_project_total !== undefined ? !!counts_in_project_total : item.counts_in_project_total,
      });
      return res.status(200).json({ data: item });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  destroy: async (req, res) => {
    try {
      const item = await db.BudgetItemType.findByPk(req.params.id);
      if (!item) return res.status(404).json({ error: "Rubro de presupuesto no encontrado." });

      const usageCount = await db.BudgetLaborLine.count({ where: { budget_item_type_id: item.id } });
      if (usageCount > 0) {
        return res.status(400).json({ error: `No se puede eliminar: está usado en ${usageCount} línea(s) de presupuesto. Desactívelo en su lugar.` });
      }

      await item.destroy();
      return res.status(200).json({ message: "Rubro de presupuesto eliminado." });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};
