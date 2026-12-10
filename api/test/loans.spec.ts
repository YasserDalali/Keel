import { env } from "cloudflare:test";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { requireRole } from "../src/middleware/requireRole";
import type { Bindings, Variables } from "../src/types";
import app from "../src/index";
import { signJwt } from "../src/contexts/identity/infrastructure/jwt";
import { upsertPlaidItem } from "./support/fixtures";

async function authHeaderFor(userId: string, role: "borrower" | "officer" | "admin"): Promise<Record<string, string>> {
  const token = await signJwt({ sub: userId, role }, env.JWT_SECRET, 3600);
  return { Authorization: `Bearer ${token}` };
}

async function insertTestUser(userId: string, email: string, role: "borrower" | "officer" | "admin"): Promise<void> {
  await env.DB.prepare("INSERT INTO users (id, email, password_hash, role, email_verified_at) VALUES (?, ?, 'unused', ?, CURRENT_TIMESTAMP)")
    .bind(userId, email, role)
    .run();
}

// Seed a connected bank + approved profile so the borrower clears the loan risk gate.
async function enableBorrowing(userId: string, bankScore = 90): Promise<void> {
  await upsertPlaidItem(env.DB, env.PII_ENCRYPTION_KEY, {
    userId,
    itemId: "item-x",
    accessToken: "access-x",
    institutionName: "Test Bank",
    bankSafetyScore: bankScore,
    bankSignals: "{}",
  });
  await env.DB.prepare(
    `INSERT INTO profiles (user_id, first_name, last_name, phone, address, national_id_number, kyc_status)
     VALUES (?, 'e', 'e', ?, 'e', ?, 'approved')`
  )
    .bind(userId, crypto.randomUUID(), crypto.randomUUID())
    .run();
}

describe("POST /api/loans", () => {
  it("creates a pending loan request for the authenticated borrower", async () => {
    const borrowerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "loan-borrower@example.com", "borrower");
    await enableBorrowing(borrowerId);
    const headers = await authHeaderFor(borrowerId, "borrower");

    const res = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 1200, termMonths: 6 }),
      },
      env
    );

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.status).toBe("pending");
    expect(typeof body.id).toBe("string");
  });

  it("refuses with 403 email_unverified until the email address is confirmed", async () => {
    const borrowerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "unverified-borrower@example.com", "borrower");
    await enableBorrowing(borrowerId);
    await env.DB.prepare("UPDATE users SET email_verified_at = NULL WHERE id = ?").bind(borrowerId).run();
    const headers = await authHeaderFor(borrowerId, "borrower");

    const res = await app.request(
      "/api/loans",
      { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ amount: 1200, termMonths: 6 }) },
      env
    );
    expect(res.status).toBe(403);
    expect((await res.json<{ code: string }>()).code).toBe("email_unverified");
  });

  it("rejects a non-positive amount with 400", async () => {
    const borrowerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "bad-amount@example.com", "borrower");
    const headers = await authHeaderFor(borrowerId, "borrower");

    const res = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: -5, termMonths: 6 }),
      },
      env
    );

    expect(res.status).toBe(400);
  });

  it("rejects a fractional term with 400", async () => {
    const borrowerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "fractional-term@example.com", "borrower");
    const headers = await authHeaderFor(borrowerId, "borrower");

    const res = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 1200, termMonths: 2.5 }),
      },
      env
    );

    expect(res.status).toBe(400);
  });

  it("returns 403 when user has no KYC-approved profile", async () => {
    const userId = crypto.randomUUID();
    await insertTestUser(userId, `kyc-gate-${userId}@test.com`, "borrower");
    // bank connected but no profile row — KYC gate must fire
    await upsertPlaidItem(env.DB, env.PII_ENCRYPTION_KEY, {
      userId,
      itemId: "item-kyc",
      accessToken: "access-kyc",
      institutionName: "Test Bank",
      bankSafetyScore: 90,
      bankSignals: "{}",
    });
    const headers = await authHeaderFor(userId, "borrower");

    const res = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 500, termMonths: 6 }),
      },
      env
    );

    expect(res.status).toBe(403);
    expect((await res.json() as { error: string }).error).toMatch(/KYC/i);
  });
});

describe("GET /api/loans/:id", () => {
  it("returns the loan and its (empty, pre-approval) installments", async () => {
    const borrowerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "loan-getter@example.com", "borrower");
    await enableBorrowing(borrowerId);
    const headers = await authHeaderFor(borrowerId, "borrower");

    const createRes = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 500, termMonths: 3 }),
      },
      env
    );
    const { id } = await createRes.json<{ id: string }>();

    const getRes = await app.request(`/api/loans/${id}`, { headers }, env);
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.loan.id).toBe(id);
    expect(body.installments).toEqual([]);
  });
});

describe("POST /api/loans/:id/approve", () => {
  it("activates the loan, creates installments, and records a disbursement", async () => {
    const borrowerId = crypto.randomUUID();
    const officerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "approve-borrower@example.com", "borrower");
    await enableBorrowing(borrowerId);
    await insertTestUser(officerId, "approve-officer@example.com", "officer");
    const borrowerHeaders = await authHeaderFor(borrowerId, "borrower");
    const officerHeaders = await authHeaderFor(officerId, "officer");

    const createRes = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...borrowerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 1200, termMonths: 6 }),
      },
      env
    );
    const { id: loanId } = await createRes.json<{ id: string }>();

    const approveRes = await app.request(
      `/api/loans/${loanId}/approve`,
      { method: "POST", headers: officerHeaders },
      env
    );
    expect(approveRes.status).toBe(200);
    const approveBody = await approveRes.json<{ status: string; installmentCount: number; documentId: string }>();
    expect(approveBody.status).toBe("active");
    expect(approveBody.installmentCount).toBe(6);
    expect(typeof approveBody.documentId).toBe("string");

    const getRes = await app.request(`/api/loans/${loanId}`, { headers: borrowerHeaders }, env);
    const getBody = await getRes.json();
    expect(getBody.loan.status).toBe("active");
    expect(getBody.installments).toHaveLength(6);

    const txRes = await env.DB.prepare(
      "SELECT type, amount FROM transactions WHERE loan_id = ?"
    )
      .bind(loanId)
      .all<{ type: string; amount: number }>();
    expect(txRes.results).toEqual([{ type: "disbursement", amount: 1200 }]);
  });

  it("rejects re-approving an already-active loan with a non-success status", async () => {
    const borrowerId = crypto.randomUUID();
    const officerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "double-approve-borrower@example.com", "borrower");
    await enableBorrowing(borrowerId);
    await insertTestUser(officerId, "double-approve-officer@example.com", "officer");
    const borrowerHeaders = await authHeaderFor(borrowerId, "borrower");
    const officerHeaders = await authHeaderFor(officerId, "officer");

    const createRes = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...borrowerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 1200, termMonths: 6 }),
      },
      env
    );
    const { id: loanId } = await createRes.json<{ id: string }>();

    const firstApprove = await app.request(
      `/api/loans/${loanId}/approve`,
      { method: "POST", headers: officerHeaders },
      env
    );
    expect(firstApprove.status).toBe(200);

    const secondApprove = await app.request(
      `/api/loans/${loanId}/approve`,
      { method: "POST", headers: officerHeaders },
      env
    );
    expect(secondApprove.status).not.toBe(200);
    expect([404, 409]).toContain(secondApprove.status);

    const installmentsRes = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM installments WHERE loan_id = ?"
    )
      .bind(loanId)
      .first<{ count: number }>();
    expect(installmentsRes?.count).toBe(6);
  });

  it("rejects approval from a borrower with 403", async () => {
    const borrowerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "no-approve@example.com", "borrower");
    await enableBorrowing(borrowerId);
    const headers = await authHeaderFor(borrowerId, "borrower");

    const createRes = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 500, termMonths: 3 }),
      },
      env
    );
    const { id: loanId } = await createRes.json<{ id: string }>();

    const approveRes = await app.request(
      `/api/loans/${loanId}/approve`,
      { method: "POST", headers },
      env
    );
    expect(approveRes.status).toBe(403);
  });
});

describe("POST /api/loans/:id/installments/:installmentId/pay", () => {
  async function createActiveLoanWithInstallments(
    borrowerHeaders: Record<string, string>,
    officerHeaders: Record<string, string>,
    amount: number,
    termMonths: number
  ): Promise<{ loanId: string; installmentIds: string[] }> {
    const createRes = await app.request(
      "/api/loans",
      {
        method: "POST",
        headers: { ...borrowerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ amount, termMonths }),
      },
      env
    );
    const { id: loanId } = await createRes.json<{ id: string }>();

    await app.request(`/api/loans/${loanId}/approve`, { method: "POST", headers: officerHeaders }, env);

    const getRes = await app.request(`/api/loans/${loanId}`, { headers: borrowerHeaders }, env);
    const { installments } = await getRes.json<{ installments: { id: string }[] }>();

    return { loanId, installmentIds: installments.map((i) => i.id) };
  }

  it("marks an installment paid and records a repayment transaction", async () => {
    const borrowerId = crypto.randomUUID();
    const officerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "pay-borrower@example.com", "borrower");
    await enableBorrowing(borrowerId);
    await insertTestUser(officerId, "pay-officer@example.com", "officer");
    const borrowerHeaders = await authHeaderFor(borrowerId, "borrower");
    const officerHeaders = await authHeaderFor(officerId, "officer");

    const { loanId, installmentIds } = await createActiveLoanWithInstallments(
      borrowerHeaders,
      officerHeaders,
      300,
      3
    );

    const payRes = await app.request(
      `/api/loans/${loanId}/installments/${installmentIds[0]}/pay`,
      {
        method: "POST",
        headers: { ...borrowerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 105, paymentMethod: "mock_gateway" }),
      },
      { ...env, DEMO_MODE: "true" }
    );

    expect(payRes.status).toBe(200);
    const body = await payRes.json<{ status: string; documentId: string }>();
    expect(body.status).toBe("paid");
    expect(typeof body.documentId).toBe("string");
  });

  it("flips the loan to fully_paid once every installment is paid", async () => {
    const borrowerId = crypto.randomUUID();
    const officerId = crypto.randomUUID();
    await insertTestUser(borrowerId, "fully-paid-borrower@example.com", "borrower");
    await enableBorrowing(borrowerId);
    await insertTestUser(officerId, "fully-paid-officer@example.com", "officer");
    const borrowerHeaders = await authHeaderFor(borrowerId, "borrower");
    const officerHeaders = await authHeaderFor(officerId, "officer");

    const { loanId, installmentIds } = await createActiveLoanWithInstallments(
      borrowerHeaders,
      officerHeaders,
      200,
      2
    );

    for (const installmentId of installmentIds) {
      await app.request(
        `/api/loans/${loanId}/installments/${installmentId}/pay`,
        {
          method: "POST",
          headers: { ...borrowerHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ amount: 105, paymentMethod: "mock_gateway" }),
        },
        { ...env, DEMO_MODE: "true" }
      );
    }

    const getRes = await app.request(`/api/loans/${loanId}`, { headers: borrowerHeaders }, env);
    const { loan } = await getRes.json<{ loan: { status: string } }>();
    expect(loan.status).toBe("fully_paid");
  });
});

describe("requireRole", () => {
  function buildTestApp() {
    const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    app.use("*", async (c, next) => {
      c.set("role", c.req.header("X-Test-Role") as Variables["role"]);
      await next();
    });
    app.get("/officer-only", requireRole("officer", "admin"), (c) => c.json({ ok: true }));
    return app;
  }

  it("allows a role in the allowed list", async () => {
    const app = buildTestApp();
    const res = await app.request("/officer-only", { headers: { "X-Test-Role": "officer" } }, env);
    expect(res.status).toBe(200);
  });

  it("rejects a role not in the allowed list with 403", async () => {
    const app = buildTestApp();
    const res = await app.request("/officer-only", { headers: { "X-Test-Role": "borrower" } }, env);
    expect(res.status).toBe(403);
  });
});
