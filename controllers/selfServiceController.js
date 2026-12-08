const { sendServerError } = require("../helpers/httpErrors");
const db = require("../models");
const { Op } = require("sequelize");
const { getMaxLoanAmount } = require("../helpers/systemSettings");
const { findActiveLoan } = require("../helpers/loanValidations");
const { findTerminationInForce } = require("../services/terminationGuards");

// Helper para obtener el empleado vinculado al usuario logueado
const getMyEmployee = async (userId) => {
    return await db.Employee.findOne({ where: { user_id: userId } });
};

const { getVacationBalance } = require("../services/vacationBalanceService");

// Helper to check minimum seniority (years since hire_date) required to request a loan
const hasMinimumSeniority = (hireDate, years = 1) => {
  if (!hireDate) return false;
  const today = new Date();
  const hire = new Date(hireDate);
  const diffYears = (today - hire) / (1000 * 60 * 60 * 24 * 365.25);
  return diffYears >= years;
};

module.exports = {
    getMyProfile: async (req, res) => {
        try {
            const employee = await db.Employee.findOne({
                where: { user_id: req.user.id },
                include: [
                    { model: db.EmployeeSize, as: "sizes", include: [{ model: db.EppItem, as: "eppItem", attributes: ["id", "name", "category", "size_type"] }] },
                ],
            });
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            return res.status(200).json({ data: employee });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyDocuments: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const documents = await db.EntityDocument.findAll({
                where: {
                    entity_type: 'employee',
                    entity_id: employee.id
                },
                order: [['created_at', 'DESC']]
            });

            return res.status(200).json({ data: documents });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyTimeEntries: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const { from, to } = req.query;
            let whereClause = { employee_id: employee.id };

            if (from || to) {
                whereClause.date = {};
                if (from) whereClause.date[Op.gte] = from;
                if (to) whereClause.date[Op.lte] = to;
            }

            const entries = await db.TimeEntry.findAll({
                where: whereClause,
                order: [['date', 'DESC']]
            });

            return res.status(200).json({ data: entries });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyAttendance: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const attendances = await db.Attendance.findAll({
                where: { employee_id: employee.id },
                order: [['date', 'DESC']]
            });

            return res.status(200).json({ data: attendances });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyToolsInRepair: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const tools = await db.Tool.findAll({
                where: { repair_responsible_id: employee.id, status: 'in_repair' },
                include: [{ model: db.ToolType, as: 'toolType' }],
                order: [['updated_at', 'DESC']],
            });

            return res.status(200).json({ data: tools });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMySafetyEquipment: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const equipments = await db.SafetyEquipment.findAll({
                where: { employee_id: employee.id },
                include: [{
                    model: db.EppItem,
                    as: 'eppItem'
                }],
                order: [['delivered_date', 'DESC']]
            });

            return res.status(200).json({ data: equipments });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyAdvances: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const advances = await db.SalaryAdvance.findAll({
                where: { employee_id: employee.id },
                order: [['date', 'DESC']]
            });

            return res.status(200).json({ data: advances });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyPayroll: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            // Only return confirmed or paid payroll entries
            const payrolls = await db.PayrollEntry.findAll({
                where: { 
                    employee_id: employee.id,
                    status: {
                        [Op.in]: ['confirmed', 'paid']
                    }
                },
                include: [
                    {
                        model: db.PayPeriod,
                        as: 'payPeriod'
                    },
                    {
                        model: db.PayrollAdjustment,
                        as: 'adjustments',
                        // Solo lo que ve el empleado: sin is_remunerative ni ningún dato interno del
                        // cálculo del aguinaldo (PLAN_SAC.md §6.3).
                        attributes: ['id', 'label', 'amount', 'type']
                    },
                    {
                        // La línea de préstamo del recibo. Sin el motivo ni quién cambió la cuota.
                        model: db.LoanInstallment,
                        as: 'loanInstallments',
                        attributes: [
                            'id', 'loan_id', 'installment_number', 'kind', 'status',
                            'principal_amount', 'interest_amount', 'total_amount', 'paid_amount', 'carried_amount'
                        ],
                        include: [
                            { model: db.Loan, as: 'loan', attributes: ['id', 'currency', 'num_installments'] },
                            { model: db.LoanPayment, as: 'payment', attributes: ['id', 'exchange_rate', 'amount_ars', 'date'] }
                        ]
                    }
                ],
                order: [['created_at', 'DESC']]
            });

            return res.status(200).json({ data: payrolls });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyLeaveRequests: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const leaveRequests = await db.LeaveRequest.findAll({
                where: { employee_id: employee.id },
                order: [['start_date', 'DESC']]
            });

            return res.status(200).json({ data: leaveRequests });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyVacationBalance: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const data = await getVacationBalance(employee);
            return res.status(200).json({ data });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    requestAdvance: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const { amount, notes } = req.body;
            if (!amount || Number(amount) <= 0) {
                return res.status(400).json({ error: "El monto es obligatorio y debe ser mayor a cero." });
            }

            if (await findTerminationInForce(employee.id)) {
                return res.status(400).json({ error: "No podés solicitar adelantos: tu egreso ya fue registrado." });
            }

            // No se asigna pay_period_id acá: eso lo hace automáticamente la generación de
            // liquidación (payrollController) en base a la fecha, cuando la quincena
            // correspondiente se procese de verdad. Asignarlo antes marcaría el adelanto
            // como "descontado" sin que ninguna liquidación lo haya restado realmente.
            const advance = await db.SalaryAdvance.create({
                employee_id: employee.id,
                amount,
                requested_amount: amount,
                date: new Date().toISOString().split("T")[0],
                notes,
                status: "pending",
                requested_by: req.user.id,
            });

            return res.status(201).json({ data: advance });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    cancelMyAdvance: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const advance = await db.SalaryAdvance.findOne({
                where: { id: req.params.id, employee_id: employee.id },
            });
            if (!advance) return res.status(404).json({ error: "Adelanto no encontrado." });
            if (advance.status !== "pending") {
                return res.status(400).json({ error: `No se puede cancelar un adelanto en estado: ${advance.status}` });
            }

            await advance.destroy();
            return res.status(200).json({ data: advance });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    getMyLoans: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            // Con el plan de cuotas y los intereses por postergación, sin motivos internos ni
            // nombres de quien los cargó (FLOWS.md §92).
            const loans = await db.Loan.findAll({
                where: { employee_id: employee.id },
                include: [
                    {
                        model: db.LoanInstallment,
                        as: 'installments',
                        separate: true,
                        order: [['installment_number', 'ASC']],
                        attributes: [
                            'id', 'loan_id', 'installment_number', 'kind', 'status', 'due_year', 'due_month',
                            'due_period_type', 'total_amount', 'paid_amount', 'carried_amount', 'payroll_entry_id'
                        ],
                        // Solo el estado: una cuota de una liquidación sin pagar no se muestra como pagada.
                        include: [{ model: db.PayrollEntry, as: 'payrollEntry', attributes: ['id', 'status'] }]
                    },
                    {
                        model: db.LoanInterestApplication,
                        as: 'interestApplications',
                        separate: true,
                        order: [['applied_at', 'ASC']],
                        where: { status: 'active' },
                        attributes: ['id', 'loan_id', 'applied_at', 'interest_amount', 'base_type', 'status']
                    }
                ],
                order: [['created_at', 'DESC']]
            });

            return res.status(200).json({ data: loans });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    requestLoan: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            if (!hasMinimumSeniority(employee.hire_date, 1)) {
                return res.status(403).json({ error: "Necesitás al menos 1 año de antigüedad para solicitar un préstamo." });
            }

            const { amount, notes, requested_num_installments } = req.body;
            if (!amount || Number(amount) <= 0) {
                return res.status(400).json({ error: "El monto es obligatorio y debe ser mayor a cero." });
            }

            if (await findTerminationInForce(employee.id)) {
                return res.status(400).json({ error: "No podés solicitar préstamos: tu egreso ya fue registrado." });
            }

            const maxLoanAmount = await getMaxLoanAmount();
            if (Number(amount) > maxLoanAmount) {
                return res.status(400).json({ error: `El monto supera el tope máximo de préstamo permitido ($${maxLoanAmount}).` });
            }

            const existingActiveLoan = await findActiveLoan(employee.id);
            if (existingActiveLoan) {
                return res.status(400).json({ error: "Ya tenés un préstamo activo — no podés solicitar otro hasta saldarlo." });
            }

            const loan = await db.Loan.create({
                employee_id: employee.id,
                plan_type: "fixed_installments",
                currency: "ARS",
                amount,
                requested_amount: amount,
                requested_num_installments: requested_num_installments ? Number(requested_num_installments) : null,
                remaining_balance: amount,
                start_date: new Date().toISOString().split("T")[0],
                notes,
                status: "pending",
                requested_by: req.user.id,
            });

            return res.status(201).json({ data: loan });
        } catch (error) {
            return sendServerError(res, error);
        }
    },

    cancelMyLoan: async (req, res) => {
        try {
            const employee = await getMyEmployee(req.user.id);
            if (!employee) return res.status(403).json({ error: "No tenés un legajo de empleado vinculado." });

            const loan = await db.Loan.findOne({
                where: { id: req.params.id, employee_id: employee.id },
            });
            if (!loan) return res.status(404).json({ error: "Préstamo no encontrado." });
            if (loan.status !== "pending") {
                return res.status(400).json({ error: `No se puede cancelar un préstamo en estado: ${loan.status}` });
            }

            await loan.update({ status: "cancelled" });
            return res.status(200).json({ data: loan });
        } catch (error) {
            return sendServerError(res, error);
        }
    }
};
