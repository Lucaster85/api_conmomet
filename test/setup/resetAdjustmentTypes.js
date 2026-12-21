"use strict";
// Los tipos de actualización de sistema (FLOWS.md §109) los siembra la migración y NO se truncan entre tests. Un test puede renombrarlos o desactivarlos, y si la corrida se corta en el
// medio (un timeout, la suspensión de la Mac) quedarían así para el resto de la suite. Esta función los devuelve a como los deja la migración, y borra los que creó un test.
const SYSTEM_TYPES = [["ipc_indec", "IPC INDEC", 1], ["uocra", "UOCRA", 2], ["other", "Otro", 3]];

async function resetAdjustmentTypes(db) {
  await db.sequelize.query("DELETE FROM AdjustmentTypes WHERE is_system = 0");
  for (const [key, name, sortOrder] of SYSTEM_TYPES) {
    await db.sequelize.query("UPDATE AdjustmentTypes SET name = ?, active = 1, sort_order = ? WHERE `key` = ? AND is_system = 1", { replacements: [name, sortOrder, key] });
  }
}

module.exports = { resetAdjustmentTypes };
