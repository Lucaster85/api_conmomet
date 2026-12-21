"use strict";

/**
 * `ClientPurchaseOrders.adjustment_type` e `InvoiceLines.adjustment_type` pasan de ENUM('ipc_indec','uocra','other') a VARCHAR(40) con FK a
 * `AdjustmentTypes.key` (RESTRICT). Los valores que ya hay son las tres claves sembradas, así que no se transforma ningún dato.
 *
 * `down`: vuelve al ENUM. FALLA si alguna fila usa un tipo creado después (MySQL en modo estricto no trunca): primero hay que pasar esas filas a un tipo
 * de los tres de origen.
 */

const FK_ORDERS = "client_purchase_orders_adjustment_type_fk";
const FK_LINES = "invoice_lines_adjustment_type_fk";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE ClientPurchaseOrders MODIFY COLUMN adjustment_type VARCHAR(40) NOT NULL DEFAULT 'ipc_indec'");
    await q("ALTER TABLE InvoiceLines MODIFY COLUMN adjustment_type VARCHAR(40) NULL");
    await q(`ALTER TABLE ClientPurchaseOrders ADD CONSTRAINT ${FK_ORDERS} FOREIGN KEY (adjustment_type) REFERENCES AdjustmentTypes (\`key\`) ON UPDATE CASCADE ON DELETE RESTRICT`);
    await q(`ALTER TABLE InvoiceLines ADD CONSTRAINT ${FK_LINES} FOREIGN KEY (adjustment_type) REFERENCES AdjustmentTypes (\`key\`) ON UPDATE CASCADE ON DELETE RESTRICT`);
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`ALTER TABLE InvoiceLines DROP FOREIGN KEY ${FK_LINES}`);
    await q(`ALTER TABLE ClientPurchaseOrders DROP FOREIGN KEY ${FK_ORDERS}`);
    await q("ALTER TABLE InvoiceLines MODIFY COLUMN adjustment_type ENUM('ipc_indec','uocra','other') NULL");
    await q("ALTER TABLE ClientPurchaseOrders MODIFY COLUMN adjustment_type ENUM('ipc_indec','uocra','other') NOT NULL DEFAULT 'ipc_indec'");
  },
};
