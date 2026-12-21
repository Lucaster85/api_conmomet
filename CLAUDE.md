# api_conmomet — Testing

Stack mínimo de tests, agregado para respaldar el trabajo de edición concurrente e historial de
Presupuestos (ver `FLOWS.md` §35 en la raíz del proyecto). Cubre lo que esa feature toca, no
toda la app — `../PLAN_TESTS.md` tiene el plan completo (16 secciones) si se retoma más adelante.

## Preparar la base de test

No hace falta Docker: la suite usa la MISMA instancia local de MySQL que `npm run dev` (la de
`DATABASE_*` en `.env`), en una base separada (`api_conmomet_test`) para poder truncarla y
recrearla sin tocar la de desarrollo.

```bash
npm run db:test:reset   # DROP + CREATE api_conmomet_test + todas las migraciones
```

`LOCAL_TEST_DATABASE_URL` (en `.env`) **tiene que apuntar a localhost** y a un nombre de base
distinto de `DATABASE_NAME`. `scripts/resetTestDb.js` aborta si no es así en cualquiera de los
dos casos — hace `DROP DATABASE`, y comparte servidor con la base de desarrollo.

**No es lo mismo que un `DATABASE_URL_STAGING`** que puedas tener guardado en tu `.env`
personal para mirar el ambiente de Railway que deployea `develop` — son variables distintas a
propósito, para que nunca se confundan entre sí.

`npm run db:test:reset` reconstruye el schema desde las ~185 migraciones (nunca
`sequelize.sync()`): es lo único que garantiza que la suite ejercita el mismo schema que
producción. Corre una sola vez por sesión de trabajo, no antes de cada test.

## Correr las suites

```bash
npm test               # unit + integration
npm run test:unit       # sin DB, rápido — el que corre en pre-push
npm run test:integration # contra la DB de test, en serie (--runInBand)
npm run test:watch      # unit en watch mode
```

`unit` y `integration` son dos *projects* de Jest (`jest.config.js`). `integration` tiene que
correr siempre con `--runInBand`: compart en la misma base, y cada test se aísla con un
`TRUNCATE` en `afterEach` (`test/setup/truncate.js`) — correrlos en paralelo rompería
ese aislamiento. El `afterEach` trunca **solo las tablas que el test tocó** (las que tienen filas o cuyo
`AUTO_INCREMENT` avanzó), no las ~100 de la base: antes cada test pagaba ~0,3 s de TRUNCATEs vacíos. Los ids
siguen empezando en 1 en cada test.

**No corras dos corridas de tests a la vez contra la misma base de test** (por ejemplo, tu suite completa
en una terminal y un archivo suelto desde otra): se truncan las tablas entre sí y aparecen fallas
fantasma (duplicados, filas que desaparecen).

## Qué NO se trunca entre tests

`test/setup/truncate.js` deja afuera `Permissions`, `Roles`, `SystemSettings`, `role_permission`
(sembrados una vez por `runSeed` en `test/setup/globalSetup.js`) y tres catálogos que vienen de
migraciones con `bulkInsert` incondicional, no de `runSeed`: `Providers` (la fila `is_system`,
"Sin especificar", la necesita `materialPriceService.js#getUnspecifiedProvider`),
`BudgetItemTypes` y `MaterialUnits`. Si un factory crea filas en esas tres tablas, usá un
sufijo random en cualquier columna `unique` (ver `test/factories/budget.js#createMaterialUnit`)
— no se limpian entre corridas sueltas de `test:integration` sin un `db:test:reset` en el medio.

Todo lo demás (`Users`, `Budgets`, `BudgetLaborLines`, etc.) se trunca después de cada test, y
**también al arrancar la suite** (`globalSetup.js`): una corrida cortada a mitad de un test
(timeout, suspensión de la Mac, Ctrl+C) no contamina la siguiente. La lógica está en
`test/setup/truncateTables.js`; `truncate.js` solo tiene los hooks de Jest.
Ningún test debe asumir que el usuario admin del seed existe — minteá tus propios actores con
`test/helpers/auth.js#createActor`.

`Roles` y `AdjustmentTypes` **no se truncan**, así que un test que crea filas ahí con nombres fijos
tiene que borrarlas: los nombres de rol son únicos y la siguiente corrida sobre la misma base
chocaría con `name must be unique`. Ver `roles.duplicate.test.js` (borra los roles que crea) y
`test/setup/resetAdjustmentTypes.js` (devuelve los tipos de actualización de sistema a como los deja
la migración y borra los que creó un test).

## Escribir un test nuevo

- `test/unit/<modulo>.test.js` — espejo de `helpers/`/`services/`, sin DB.
- `test/integration/<recurso>.<accion>.test.js` — un `describe` por endpoint, usando
  `test/helpers/auth.js` (`createActor`, `as`) y `test/factories/budget.js`.
- Nombres de `it()` **en español**, describiendo el comportamiento observable, sin "should".
  Ej: `it('omite material_cost_snapshot sin material_costs_read')`.
- Todo endpoint nuevo lleva su test de permisos: con el permiso exacto, sin él, y con
  `admin_granted` (bypass).

## Red de pre-push (opcional, no activada por defecto)

```bash
git config core.hooksPath .githooks
```

Corre `test:unit` antes de cada `git push` (rápido, sin DB). No se activó automáticamente —
es un cambio de configuración de git, y lo corre quien lo quiera.
