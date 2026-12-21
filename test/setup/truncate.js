"use strict";
// Aislamiento entre tests de integración: TRUNCATE de todo menos el "nivel 1" (referencia,
// sembrado una sola vez por runSeed en globalSetup). Nunca DELETE FROM — en una tabla vacía es
// instantáneo, y a diferencia de DELETE reinicia el auto_increment, así que los ids son
// predecibles test a test.
//
// Nivel 1 — no se trunca nunca: Permissions, Roles, SystemSettings (sembrados por runSeed en
// globalSetup) + role_permission (los permisos del ROL admin, asignados una sola vez en el
// seed). Users y user_permission SÍ se truncan (nivel 2): cada test mintea sus propios actores.
//
//
// La lógica vive en truncateTables.js (también la usa el arranque de la suite). Acá solo están los hooks de Jest.
const db = require("../../models");
const { truncateDirtyTables } = require("./truncateTables");

afterEach(() => truncateDirtyTables(db));

afterAll(async () => {
  await db.sequelize.close();
});
