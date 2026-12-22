const { Op } = require("sequelize");
const db = require("../models");

const MINUTES_PER_HOUR = 60;

function toMinutes(time) {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * MINUTES_PER_HOUR + minutes;
}

// Horas de USO del vehículo en un día: une los horarios que se pisan. Dos empleados con la misma grúa de 7 a 16 son 9 hs de grúa, no 18.
function mergedHours(entries) {
  const ranges = entries
    .map((e) => [toMinutes(e.check_in), toMinutes(e.check_out)])
    .sort((a, b) => a[0] - b[0]);

  let total = 0;
  let coveredUntil = -Infinity;
  for (const [start, end] of ranges) {
    if (end <= coveredUntil) continue;
    total += end - Math.max(start, coveredUntil);
    coveredUntil = end;
  }
  return total / MINUTES_PER_HOUR;
}

// Una fila por vehículo, de más a menos horas, a partir de los registros de loadVehicleEntries.
function summarizeVehicleUsage(entries) {
  const byVehicle = new Map();
  for (const entry of entries) {
    if (!byVehicle.has(entry.vehicle_id)) byVehicle.set(entry.vehicle_id, []);
    byVehicle.get(entry.vehicle_id).push(entry);
  }

  return [...byVehicle.values()]
    .map((vehicleEntries) => {
      const byDate = new Map();
      const projects = new Map();
      for (const entry of vehicleEntries) {
        if (!byDate.has(entry.date)) byDate.set(entry.date, []);
        byDate.get(entry.date).push(entry);
        projects.set(entry.project_id, { id: entry.project_id, code: entry.project.code });
      }
      const dates = [...byDate.keys()].sort();
      const hours = [...byDate.values()].reduce((sum, dayEntries) => sum + mergedHours(dayEntries), 0);
      const { id, brand, model, plate, type, deletedAt } = vehicleEntries[0].vehicle;

      return {
        vehicle: { id, brand, model, plate, type, deleted: !!deletedAt },
        hours: Math.round(hours * 100) / 100,
        days: dates.length,
        first_date: dates[0],
        last_date: dates[dates.length - 1],
        projects: [...projects.values()].sort((a, b) => a.code.localeCompare(b.code)),
      };
    })
    .sort((a, b) => b.hours - a.hours || a.vehicle.plate.localeCompare(b.vehicle.plate));
}

// Horas aprobadas con vehículo de esos proyectos. Los vehículos eliminados también vienen: es historial.
async function loadVehicleEntries(projectIds) {
  if (projectIds.length === 0) return [];
  return db.TimeEntry.findAll({
    where: { project_id: { [Op.in]: projectIds }, vehicle_id: { [Op.ne]: null }, status: "approved" },
    attributes: ["id", "project_id", "vehicle_id", "date", "check_in", "check_out"],
    include: [
      { model: db.Vehicle, as: "vehicle", paranoid: false, required: true },
      { model: db.Project, as: "project", attributes: ["id", "code"], required: true },
    ],
  });
}

// Vehículos utilizados según la Carga de Horas (FLOWS.md §118): los del proyecto y los del proyecto con sus adicionales.
async function buildVehicleUsage(projectId, childIds = []) {
  const entries = await loadVehicleEntries([projectId, ...childIds]);
  return {
    vehicle_usage_own: summarizeVehicleUsage(entries.filter((e) => e.project_id === projectId)),
    vehicle_usage_total: summarizeVehicleUsage(entries),
  };
}

module.exports = { mergedHours, summarizeVehicleUsage, buildVehicleUsage };
