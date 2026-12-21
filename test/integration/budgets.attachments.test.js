"use strict";
// POST/DELETE /budgets/:id/attachments — archivos externos del presupuesto (FLOWS.md §97). El bucket se mockea.
jest.mock("../../helpers/r2Storage", () => ({
  ...jest.requireActual("../../helpers/r2Storage"),
  uploadToR2: jest.fn(),
  deleteFromR2: jest.fn(),
}));

const db = require("../../models");
const { uploadToR2, deleteFromR2 } = require("../../helpers/r2Storage");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget } = require("../factories/budget");

let uploads = 0;
beforeEach(() => {
  uploadToR2.mockReset();
  deleteFromR2.mockReset();
  uploadToR2.mockImplementation(async (file, folder) => {
    uploads += 1;
    return `https://files.test/${folder}/${uploads}`;
  });
  deleteFromR2.mockResolvedValue(undefined);
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const editor = () => createActor({ permissions: ["budgets_read", "budgets_update", "budget_prices_read"] });

async function budgetIn(actor, status = "draft") {
  const client = await createClient();
  return createBudget({ clientId: client.id, createdBy: actor.user.id, status });
}

const upload = (actor, budgetId, files = [["presupuesto.docx", DOCX]]) => files.reduce(
  (request, [name, type]) => request.attach("files", Buffer.from("contenido"), { filename: name, contentType: type }),
  as(actor).post(`/budgets/${budgetId}/attachments`),
);

describe("POST /budgets/:id/attachments", () => {
  it("guarda varios archivos, conserva los acentos del nombre y queda en el historial", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);

    const res = await upload(actor, budget.id, [["Señalización.docx", DOCX], ["cómputo.xlsx", XLSX]]);

    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.data.map((a) => a.file_name)).toEqual(["Señalización.docx", "cómputo.xlsx"]);
    expect(res.body.data[0].uploader.id).toBe(actor.user.id);
    expect(uploadToR2.mock.calls[0][1]).toBe(`budgets/${budget.id}/attachments`);
    const logs = await db.AuditLog.findAll({ where: { entity_type: "Budget", entity_id: budget.id, field_changed: "attachment" } });
    expect(logs.map((l) => l.new_value)).toEqual(["Señalización.docx", "cómputo.xlsx"]);
  });

  it("se puede subir con el presupuesto ya enviado y no cambia la revisión", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor, "sent");

    const res = await upload(actor, budget.id);

    expect(res.status).toBe(201);
    expect((await db.Budget.findByPk(budget.id)).revision).toBe(budget.revision);
  });

  it("con admin_granted también puede", async () => {
    const actor = await createActor({ permissions: ["admin_granted"] });
    const budget = await budgetIn(actor);
    expect((await upload(actor, budget.id)).status).toBe(201);
  });

  it.each([
    ["sin budgets_update", ["budgets_read", "budget_prices_read"]],
    ["sin budget_prices_read", ["budgets_read", "budgets_update"]],
  ])("%s responde 401 y no sube nada", async (_label, permissions) => {
    const actor = await createActor({ permissions });
    const budget = await budgetIn(actor);

    const res = await upload(actor, budget.id);

    expect(res.status).toBe(401);
    expect(uploadToR2).not.toHaveBeenCalled();
  });

  it("rechaza un formato no permitido y un envío sin archivos", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);

    expect((await upload(actor, budget.id, [["virus.exe", "application/octet-stream"]])).status).toBe(400);
    expect((await as(actor).post(`/budgets/${budget.id}/attachments`)).status).toBe(400);
    expect(uploadToR2).not.toHaveBeenCalled();
  });
});

describe("DELETE /budgets/:id/attachments/:attachmentId", () => {
  it("borra en borrador, saca el archivo del bucket y queda en el historial", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    const [file] = (await upload(actor, budget.id)).body.data;

    const res = await as(actor).delete(`/budgets/${budget.id}/attachments/${file.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(deleteFromR2).toHaveBeenCalledWith(file.file_url);
    const log = await db.AuditLog.findOne({ where: { entity_type: "Budget", entity_id: budget.id, field_changed: "attachment", action: "delete" } });
    expect(log.previous_value).toBe("presupuesto.docx");
  });

  it("con el presupuesto enviado responde 409 y no borra", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    const [file] = (await upload(actor, budget.id)).body.data;
    await budget.update({ status: "sent" });

    const res = await as(actor).delete(`/budgets/${budget.id}/attachments/${file.id}`);

    expect(res.status).toBe(409);
    expect(deleteFromR2).not.toHaveBeenCalled();
    expect(await db.BudgetAttachment.count({ where: { budget_id: budget.id } })).toBe(1);
  });

  it("no borra el archivo de otro presupuesto (404)", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    const other = await budgetIn(actor);
    const [file] = (await upload(actor, budget.id)).body.data;

    expect((await as(actor).delete(`/budgets/${other.id}/attachments/${file.id}`)).status).toBe(404);
  });
});

describe("GET /budgets con adjuntos", () => {
  it("el listado y el detalle los traen solo con budget_prices_read", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    await upload(actor, budget.id);
    const viewer = await createActor({ permissions: ["budgets_read"] });

    const detail = await as(actor).get(`/budgets/${budget.id}`);
    const list = await as(actor).get("/budgets");
    const hidden = await as(viewer).get(`/budgets/${budget.id}`);

    expect(detail.body.data.attachments.map((a) => a.file_name)).toEqual(["presupuesto.docx"]);
    expect(list.body.data[0].attachments).toHaveLength(1);
    expect(hidden.status).toBe(200);
    expect(hidden.body.data.attachments).toBeUndefined();
  });
});

describe("GET /invoices/billables/:budgetId — archivos del presupuesto desde Facturación (FLOWS.md §113)", () => {
  const BILLING = ["invoices_read"];

  async function approvedWithFile() {
    const owner = await editor();
    const budget = await budgetIn(owner, "approved");
    await upload(owner, budget.id, [["presupuesto.docx", DOCX], ["planilla.xlsx", XLSX]]);
    return budget;
  }

  it("con budget_prices_read trae los archivos para abrirlos desde el detalle de facturación", async () => {
    const budget = await approvedWithFile();
    const billing = await createActor({ permissions: [...BILLING, "budget_prices_read"] });

    const res = await as(billing).get(`/invoices/billables/${budget.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.budget_attachments.map((a) => a.file_name)).toEqual(["presupuesto.docx", "planilla.xlsx"]);
    expect(res.body.data.budget_attachments[0]).toMatchObject({ file_url: expect.stringContaining("https://files.test/"), uploader: expect.objectContaining({ id: expect.any(Number) }) });
  });

  it("sin budget_prices_read no se envían (son el presupuesto completo, con precios)", async () => {
    const budget = await approvedWithFile();
    const billing = await createActor({ permissions: BILLING });

    const res = await as(billing).get(`/invoices/billables/${budget.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.budget_attachments).toBeUndefined();
  });

  it("un presupuesto sin archivos devuelve una lista vacía", async () => {
    const owner = await editor();
    const budget = await budgetIn(owner, "approved");
    const billing = await createActor({ permissions: [...BILLING, "budget_prices_read"] });

    const res = await as(billing).get(`/invoices/billables/${budget.id}`);

    expect(res.body.data.budget_attachments).toEqual([]);
  });
});
