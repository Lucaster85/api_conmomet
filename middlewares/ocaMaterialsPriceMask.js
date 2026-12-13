"use strict";
const { userHasPermission } = require("../helpers");

// Precio de los materiales de una OCA (FLOWS.md §99): el costo, el margen y el total son datos internos (el cliente solo ve el total en el presupuesto impreso),
// así que se gatean con budget_prices_read, igual que el valor hora (ocaController#setHourlyRate). Las respuestas de /ocas devuelven la OCA completa en muchas
// rutas (líneas, materiales, anular...), así que en vez de chequear en cada una se sacan acá, a la salida, de cualquier `data` que sea una OCA (o una lista).
const PRICE_KEYS = ["materials_cost", "materials_margin_type", "materials_margin_value", "materials_total", "materials_margin"];

function strip(value) {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === "object" && "materials_cost" in value) {
    const copy = { ...value };
    for (const key of PRICE_KEYS) delete copy[key];
    return copy;
  }
  return value;
}

/** Montar con `router.use("/ocas", ocaMaterialsPriceMask)`: lee req.user recién al responder (verifyToken corre después, por ruta). */
module.exports = function ocaMaterialsPriceMask(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body && typeof body === "object" && "data" in body && !userHasPermission(req.user, "budget_prices_read")) {
      // Se serializa primero: `data` suele ser una instancia de Sequelize, que no se puede copiar con spread.
      return json({ ...body, data: strip(JSON.parse(JSON.stringify(body.data))) });
    }
    return json(body);
  };
  next();
};
