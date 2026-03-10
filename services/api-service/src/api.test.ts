/**
 * API integration test scaffolding.
 * Tests endpoint shapes and contracts; requires a running database for full integration.
 * Run with: vitest run
 */
import { describe, expect, it } from "vitest";

const API_BASE = process.env.API_BASE_URL ?? "http://localhost:9460";

async function apiFetch(path: string, init?: RequestInit) {
  const res = await fetch(`${API_BASE}${path}`, init);
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe("Health", () => {
  it("GET /healthz returns ok", async () => {
    const { status, body } = await apiFetch("/healthz");
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
  });
});

describe("Auth flow", () => {
  const username = `test_${Date.now()}`;
  const password = "test123456";
  let token = "";

  it("POST /api/v1/auth/register creates user", async () => {
    const { status, body } = await apiFetch("/api/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    expect(status).toBe(200);
    expect(body.token).toBeTruthy();
    expect(body.user.username).toBe(username);
    expect(body.user.walletBalance).toBe(100000);
    token = body.token;
  });

  it("POST /api/v1/auth/register rejects duplicate", async () => {
    const { status } = await apiFetch("/api/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    expect(status).toBe(409);
  });

  it("POST /api/v1/auth/login returns token", async () => {
    const { status, body } = await apiFetch("/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    expect(status).toBe(200);
    expect(body.token).toBeTruthy();
    token = body.token;
  });

  it("GET /api/v1/auth/me returns current user", async () => {
    const { status, body } = await apiFetch("/api/v1/auth/me", {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(body.user.username).toBe(username);
  });

  it("POST /api/v1/auth/refresh returns new token", async () => {
    const { status, body } = await apiFetch("/api/v1/auth/refresh", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(body.token).toBeTruthy();
    expect(body.token).not.toBe(token);
    token = body.token;
  });

  it("GET /api/v1/wallet/balance returns balance", async () => {
    const { status, body } = await apiFetch("/api/v1/wallet/balance", {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(typeof body.balance).toBe("number");
    expect(body.currency).toBe("chips");
  });

  it("GET /api/v1/wallet/ledger returns entries array", async () => {
    const { status, body } = await apiFetch("/api/v1/wallet/ledger", {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(Array.isArray(body.entries)).toBe(true);
  });

  it("POST /api/v1/wallet/recharge-orders creates order", async () => {
    const { status, body } = await apiFetch("/api/v1/wallet/recharge-orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ packageId: "starter", amount: 10000, provider: "test" })
    });
    expect(status).toBe(200);
    expect(body.order.status).toBe("paid");
    expect(body.order.amount).toBe(10000);
  });

  it("POST /api/v1/auth/logout revokes session", async () => {
    const { status, body } = await apiFetch("/api/v1/auth/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
  });

  it("rejects requests after logout", async () => {
    const { status } = await apiFetch("/api/v1/auth/me", {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(401);
  });
});

describe("Table & Game endpoints", () => {
  let token = "";
  let tableId = "";

  it("setup: register and login", async () => {
    const username = `tbl_${Date.now()}`;
    const { body } = await apiFetch("/api/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "test123456" })
    });
    token = body.token;
  });

  it("GET /api/v1/tables returns tables list", async () => {
    const { status, body } = await apiFetch("/api/v1/tables");
    expect(status).toBe(200);
    expect(Array.isArray(body.tables)).toBe(true);
  });

  it("POST /api/v1/tables creates a table", async () => {
    const { status, body } = await apiFetch("/api/v1/tables", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ smallBlind: 5, bigBlind: 10, maxPlayers: 4 })
    });
    expect(status).toBe(200);
    expect(body.table.tableId).toBeTruthy();
    expect(body.table.status).toBe("waiting");
    tableId = body.table.tableId;
  });

  it("POST /api/v1/tables/:tableId/join joins the table", async () => {
    const { status, body } = await apiFetch(`/api/v1/tables/${tableId}/join`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ buyIn: 1000 })
    });
    expect(status).toBe(200);
    expect(body.tableId).toBe(tableId);
    expect(body.seatNo).toBeGreaterThanOrEqual(1);
  });

  it("GET /api/v1/tables/active-seats returns my seats", async () => {
    const { status, body } = await apiFetch("/api/v1/tables/active-seats", {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(body.seats.length).toBeGreaterThanOrEqual(1);
    expect(body.seats[0].tableId).toBe(tableId);
  });

  it("GET /api/v1/games/:tableId/state returns state", async () => {
    const { status, body } = await apiFetch(`/api/v1/games/${tableId}/state`);
    expect(status).toBe(200);
    expect(body.table.tableId).toBe(tableId);
    expect(Array.isArray(body.seats)).toBe(true);
  });

  it("GET /api/v1/games/:tableId/hands returns hand list", async () => {
    const { status, body } = await apiFetch(`/api/v1/games/${tableId}/hands`);
    expect(status).toBe(200);
    expect(Array.isArray(body.hands)).toBe(true);
  });

  it("GET /api/v1/rankings/global returns rankings", async () => {
    const { status, body } = await apiFetch("/api/v1/rankings/global");
    expect(status).toBe(200);
    expect(Array.isArray(body.rankings)).toBe(true);
  });

  it("POST /api/v1/tables/:tableId/leave leaves the table", async () => {
    const { status, body } = await apiFetch(`/api/v1/tables/${tableId}/leave`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ mode: "graceful" })
    });
    expect(status).toBe(200);
    expect(body.tableId).toBe(tableId);
  });
});

describe("Agent endpoints", () => {
  let token = "";
  let agentId = "";

  it("setup: register", async () => {
    const username = `agent_${Date.now()}`;
    const { body } = await apiFetch("/api/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "test123456" })
    });
    token = body.token;
  });

  it("POST /api/v1/agents creates agent", async () => {
    const { status, body } = await apiFetch("/api/v1/agents", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ name: "TestBot", model: "gpt-4" })
    });
    expect(status).toBe(200);
    expect(body.agent.name).toBe("TestBot");
    agentId = body.agent.agentId;
  });

  it("GET /api/v1/agents lists agents", async () => {
    const { status, body } = await apiFetch("/api/v1/agents", {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(body.agents.length).toBeGreaterThanOrEqual(1);
  });

  it("POST /api/v1/agents/:agentId/bind binds gateway", async () => {
    const { status, body } = await apiFetch(`/api/v1/agents/${agentId}/bind`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ gatewayUrl: "ws://example.com/gw", gatewayToken: "tok_test" })
    });
    expect(status).toBe(200);
    expect(body.agent.status).toBe("connecting");
  });

  it("GET /api/v1/agents/:agentId/status returns status", async () => {
    const { status, body } = await apiFetch(`/api/v1/agents/${agentId}/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(body.agent.agentId).toBe(agentId);
    expect(body.agent.gatewayUrl).toBe("ws://example.com/gw");
  });

  it("POST /api/v1/agents/:agentId/unbind resets agent", async () => {
    const { status, body } = await apiFetch(`/api/v1/agents/${agentId}/unbind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(status).toBe(200);
    expect(body.agent.status).toBe("offline");
  });
});
