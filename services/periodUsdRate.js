"use strict";
const { getUsdRateConfig } = require("../helpers/systemSettings");
const { rateDateForPeriod, fetchUsdRateForDate, fetchCurrentUsdRate } = require("./exchangeRateService");

/**
 * Cotización del dólar de una quincena para las cuotas de préstamo en USD (FLOWS.md §44). Orden:
 * 1) la ya cargada a mano (no se pisa); 2) la histórica definitiva de `end_date + 1`; 3) la del
 * día, como provisoria, si la definitiva todavía no se publicó. Guarda en el período la que trae
 * de la API. `null` si ninguna responde: el caller decide (nunca se descuenta con cotización 0).
 */
async function resolvePeriodUsdRate(period) {
  if (period.usd_exchange_rate && period.usd_exchange_rate_source === "manual") {
    return { rate: Number(period.usd_exchange_rate), date: period.usd_exchange_rate_date, source: "manual" };
  }
  const config = await getUsdRateConfig();
  const ruleDate = rateDateForPeriod(period);

  const definitive = await fetchUsdRateForDate(ruleDate, config);
  const found = definitive
    ? { rate: definitive.rate, date: definitive.date }
    : await fetchCurrentUsdRate(config).then((current) => (current ? { rate: current.rate, date: ruleDate } : null));
  if (!found) return null;

  await period.update({
    usd_exchange_rate: found.rate,
    usd_exchange_rate_date: found.date,
    usd_exchange_rate_source: "api",
    usd_exchange_rate_locked_at: null,
  });
  return { ...found, source: "api" };
}

module.exports = { resolvePeriodUsdRate };
