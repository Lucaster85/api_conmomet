"use strict";
const { DataTypes } = require("sequelize");

// Cuotas flexibles de préstamos (PLAN_CUOTAS_FLEXIBLES_PRESTAMOS.md, etapa 1): una cuota se puede
// pagar en parte o postergar, y lo no cobrado pasa a la cola de saldos postergados (`carryover`).
// Aditiva: las cuotas existentes quedan `planned`; las ya cobradas reciben sus `paid_*` para que
// todo lo que suma "lo pagado" lea una sola columna.
const BASE_STATUSES = ["scheduled", "deducted", "prepaid", "cancelled"];

const COLUMNS = {
  kind: { type: DataTypes.ENUM("planned", "carryover"), allowNull: false, defaultValue: "planned" },
  paid_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  paid_principal_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  paid_interest_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  carried_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  adjustment_reason: { type: DataTypes.TEXT, allowNull: true },
  adjusted_by: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: { model: "Users", key: "id" },
    onUpdate: "CASCADE",
    onDelete: "SET NULL",
  },
  adjusted_at: { type: DataTypes.DATE, allowNull: true },
};

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.changeColumn("LoanInstallments", "status", {
      type: DataTypes.ENUM(...BASE_STATUSES, "partial", "deferred"),
      allowNull: false,
      defaultValue: "scheduled",
    });
    for (const [name, definition] of Object.entries(COLUMNS)) {
      await queryInterface.addColumn("LoanInstallments", name, definition);
    }

    // En las `prepaid` (liquidación por baja) las cuotas futuras se cobraron sin interés: lo pagado
    // sale del LoanPayment vinculado, no del total del plan.
    await queryInterface.sequelize.query(`
      UPDATE LoanInstallments li
      LEFT JOIN LoanPayments lp ON lp.id = li.loan_payment_id
      SET li.paid_amount = IF(li.status = 'prepaid', COALESCE(lp.amount, li.total_amount), li.total_amount)
      WHERE li.status IN ('deducted', 'prepaid')
    `);
    await queryInterface.sequelize.query(`
      UPDATE LoanInstallments
      SET paid_principal_amount = LEAST(principal_amount, paid_amount),
          paid_interest_amount = GREATEST(paid_amount - principal_amount, 0)
      WHERE status IN ('deducted', 'prepaid')
    `);
  },

  async down(queryInterface) {
    // Volver al esquema viejo pierde la cola: se borra lo no cobrado de ella y las cuotas parciales o
    // postergadas pasan a un estado que el esquema viejo conoce.
    await queryInterface.sequelize.query("DELETE FROM LoanInstallments WHERE kind = 'carryover' AND status = 'scheduled'");
    await queryInterface.sequelize.query("UPDATE LoanInstallments SET status = 'deducted' WHERE status = 'partial'");
    await queryInterface.sequelize.query("UPDATE LoanInstallments SET status = 'cancelled' WHERE status = 'deferred'");

    for (const name of Object.keys(COLUMNS).reverse()) {
      await queryInterface.removeColumn("LoanInstallments", name);
    }
    await queryInterface.changeColumn("LoanInstallments", "status", {
      type: DataTypes.ENUM(...BASE_STATUSES),
      allowNull: false,
      defaultValue: "scheduled",
    });
  },
};
