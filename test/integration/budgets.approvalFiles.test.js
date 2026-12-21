"use strict";
// Documentos firmados por el cliente: varios, y se suman con el presupuesto aprobado (FLOWS.md §114). El bucket se mockea.
jest.mock("../../helpers/r2Storage", () => ({
  ...jest.requireActual("../../helpers/r2Storage"),
  uploadToR2: jest.fn(),
  deleteFromR2: jest.fn(),
}));

const db = require("../../models");
const { uploadToR2, deleteFromR2 } = require("../../helpers/r2Storage");
const { createActor, as } = require("../helpers/auth");
const { createClient, createBudget } = require("../factories/budget");
const { BACKFILL_SQL } = require("../../migrations/20261221140001-create-budget-approval-files");

let uploads = 0;
beforeEach(() => {
  uploadToR2.mockReset();
  deleteFromR2.mockReset();
  uploadToR2.mockImplementation(async (file, folder) => {
    uploads += 1;
    return `https://files.test/${folder}/${uploads}-${file.originalname}`;
  });
  deleteFromR2.mockResolvedValue(undefined);
});

const PDF = "application/pdf";
const editor = () => createActor({ permissions: ["budgets_read", "budgets_update"] });

async function budgetIn(actor, status = "approved") {
  const client = await createClient();
  return createBudget({ clientId: client.id, createdBy: actor.user.id, status, approved_at: status === "approved" ? new Date() : null });
}

const attach = (request, names, field = "files") => names.reduce((req, name) => req.attach(field, Buffer.from("contenido"), { filename: name, contentType: PDF }), request);
const addFiles = (actor, budgetId, names) => attach(as(actor).post(`/budgets/${budgetId}/approval-files`), names);

describe("PUT /budgets/:id/status — aprobar con documentos firmados", () => {
  const approve = (actor, budget) => as(actor).put(`/budgets/${budget.id}/status`).field("status", "approved");

  it("aprobar con varios documentos los guarda todos", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor, "sent");

    const res = await attach(approve(actor, budget), ["firmado-1.pdf", "firmado-2.pdf", "anexo.pdf"]);

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("approved");
    expect(res.body.data.approval_files.map((f) => f.file_name)).toEqual(["firmado-1.pdf", "firmado-2.pdf", "anexo.pdf"]);
    expect(res.body.warnings).toEqual([]);
  });

  it("sigue aceptando el formato anterior (un solo archivo en `file`)", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor, "sent");

    const res = await attach(approve(actor, budget), ["firmado.pdf"], "file");

    expect(res.status).toBe(200);
    expect(res.body.data.approval_files.map((f) => f.file_name)).toEqual(["firmado.pdf"]);
  });

  it("se puede aprobar sin documentos y sumarlos después", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor, "sent");

    const res = await approve(actor, budget);

    expect(res.status).toBe(200);
    expect(res.body.data.approval_files).toEqual([]);
    expect((await addFiles(actor, budget.id, ["tarde.pdf"])).status).toBe(201);
  });

  it("un fallo del bucket no tira la aprobación: queda aprobado y avisa qué archivo falló", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor, "sent");
    uploadToR2.mockRejectedValueOnce(new Error("sin red"));

    const res = await attach(approve(actor, budget), ["firmado.pdf"]);

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("approved");
    expect(res.body.warnings[0]).toMatch(/firmado\.pdf/);
  });
});

describe("POST /budgets/:id/approval-files", () => {
  it("suma documentos con el presupuesto aprobado, varios a la vez y en tandas, conservando los anteriores", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);

    const first = await addFiles(actor, budget.id, ["a.pdf", "b.pdf"]);
    const second = await addFiles(actor, budget.id, ["c.pdf"]);

    expect(first.status).toBe(201);
    expect(first.body.data.map((f) => f.file_name)).toEqual(["a.pdf", "b.pdf"]);
    expect(second.body.data.map((f) => f.file_name)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
    expect(second.body.data[0]).toMatchObject({ file_url: expect.stringContaining("budgets/"), uploader: expect.objectContaining({ id: actor.user.id }) });
  });

  it.each(["draft", "sent", "rejected"])("no se cargan en un presupuesto %s", async (status) => {
    const actor = await editor();
    const budget = await budgetIn(actor, status);
    const res = await addFiles(actor, budget.id, ["a.pdf"]);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/aprobado/);
  });

  it("rechaza un formato no permitido y un pedido sin archivos", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    const bad = await as(actor).post(`/budgets/${budget.id}/approval-files`).attach("files", Buffer.from("x"), { filename: "virus.exe", contentType: "application/octet-stream" });
    expect(bad.status).toBe(400);
    expect((await as(actor).post(`/budgets/${budget.id}/approval-files`).send({})).status).toBe(400);
  });

  it("404 si el presupuesto no existe", async () => {
    const actor = await editor();
    expect((await addFiles(actor, 999999, ["a.pdf"])).status).toBe(404);
  });

  it("sin budgets_update responde 401; con admin_granted (bypass) puede", async () => {
    const owner = await editor();
    const budget = await budgetIn(owner);
    const viewer = await createActor({ permissions: ["budgets_read"] });
    const admin = await createActor({ role: "admin" });

    expect((await addFiles(viewer, budget.id, ["a.pdf"])).status).toBe(401);
    expect((await addFiles(admin, budget.id, ["a.pdf"])).status).toBe(201);
  });

  it("cada documento queda en el historial del presupuesto", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    await addFiles(actor, budget.id, ["a.pdf", "b.pdf"]);

    const logs = await db.AuditLog.findAll({ where: { entity_type: "Budget", entity_id: budget.id, field_changed: "approval_file", action: "create" } });
    expect(logs.map((l) => l.new_value).sort()).toEqual(["a.pdf", "b.pdf"]);
  });
});

describe("DELETE /budgets/:id/approval-files/:fileId", () => {
  it("borra un documento cargado por error (también con el presupuesto aprobado), lo saca del bucket y deja el rastro", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    const [a, b] = (await addFiles(actor, budget.id, ["a.pdf", "b.pdf"])).body.data;

    const res = await as(actor).delete(`/budgets/${budget.id}/approval-files/${a.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.map((f) => f.id)).toEqual([b.id]);
    expect(deleteFromR2).toHaveBeenCalledWith(a.file_url);
    const log = await db.AuditLog.findOne({ where: { entity_type: "Budget", entity_id: budget.id, field_changed: "approval_file", action: "delete" } });
    expect(log.previous_value).toBe("a.pdf");
  });

  it("404 si el archivo es de otro presupuesto, y sin budgets_update 401", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    const other = await budgetIn(actor);
    const [file] = (await addFiles(actor, other.id, ["a.pdf"])).body.data;
    const viewer = await createActor({ permissions: ["budgets_read"] });

    expect((await as(actor).delete(`/budgets/${budget.id}/approval-files/${file.id}`)).status).toBe(404);
    expect((await as(viewer).delete(`/budgets/${other.id}/approval-files/${file.id}`)).status).toBe(401);
  });
});

describe("dónde se ven los documentos firmados", () => {
  it("el detalle y el listado de presupuestos traen `approval_files`", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    await addFiles(actor, budget.id, ["a.pdf", "b.pdf"]);

    const detail = await as(actor).get(`/budgets/${budget.id}`);
    const list = await as(actor).get("/budgets");

    expect(detail.body.data.approval_files.map((f) => f.file_name)).toEqual(["a.pdf", "b.pdf"]);
    expect(list.body.data.find((b) => b.id === budget.id).approval_files).toHaveLength(2);
  });

  it("el detalle de facturación los trae, sin pedir permiso de precios", async () => {
    const actor = await editor();
    const budget = await budgetIn(actor);
    await addFiles(actor, budget.id, ["firmado.pdf"]);
    const billing = await createActor({ permissions: ["invoices_read"] });

    const res = await as(billing).get(`/invoices/billables/${budget.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.approval_files.map((f) => f.file_name)).toEqual(["firmado.pdf"]);
  });
});

describe("migración: el documento firmado que ya había se copia a la tabla nueva", () => {
  it("copia uno por presupuesto, con el nombre sacado de la URL y quien aprobó como autor", async () => {
    const approver = await editor();
    const creator = await editor();
    const client = await createClient();
    const withDoc = await createBudget({
      clientId: client.id, createdBy: creator.user.id, status: "approved", approved_by: approver.user.id,
      approved_document_url: "https://files.test/budgets/7/1712345-firmado cliente.pdf",
    });
    await createBudget({ clientId: client.id, createdBy: creator.user.id, status: "approved" });

    await db.sequelize.query(BACKFILL_SQL);

    const rows = await db.BudgetApprovalFile.findAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ budget_id: withDoc.id, file_name: "1712345-firmado cliente.pdf", uploaded_by: approver.user.id });
  });
});
