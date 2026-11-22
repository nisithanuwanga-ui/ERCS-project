import type { NextFunction, Request, Response } from "express";
import type { SessionData } from "express-session";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  query: vi.fn(),
  saveError: undefined as Error | undefined,
  role: "coordinator",
}));

vi.mock("../src/config.js", () => ({
  config: {
    NODE_ENV: "development",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    ALLOWED_ORIGINS: new Set(["http://127.0.0.1:5173"]),
  },
}));
vi.mock("../src/database.js", () => ({
  pool: { query: fixture.query },
  transaction: async (work: (db: { query: typeof fixture.query }) => unknown) =>
    work({ query: fixture.query }),
  audit: vi.fn(),
  history: vi.fn(),
}));
vi.mock("argon2", () => ({
  default: {
    hash: vi.fn(async () => "test-hash"),
    verify: vi.fn(async () => true),
  },
}));
// Keep the real session middleware and HTTP/auth routes, replacing only its
// database-backed store so failures are deterministic and need no live database.
vi.mock("connect-pg-simple", () => ({
  default: (session: typeof import("express-session")) =>
    class TestStore extends session.MemoryStore {
      override set(
        sid: string,
        value: SessionData,
        callback?: (error?: unknown) => void,
      ) {
        if (fixture.saveError) {
          callback?.(fixture.saveError);
          return;
        }
        super.set(sid, value, callback);
      }
    },
}));

import { createApp, requestErrors } from "../src/app.js";

const userId = "6637498d-4da0-4b46-b29a-b88393c9f5da";
const incidentId = "96a927a8-66c3-4e2c-9e95-e2f337f7ce0e";
const origin = "http://127.0.0.1:5173";
const databaseError = () =>
  Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

beforeEach(() => {
  fixture.saveError = undefined;
  fixture.role = "coordinator";
  fixture.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes("FROM users WHERE")) {
      return {
        rows: [
          {
            id: userId,
            name: "Test operator",
            email: "operator@ercs.test",
            password_hash: "test-hash",
            role: fixture.role,
            active: true,
            is_demo: false,
            session_version: 1,
          },
        ],
      };
    }
    if (sql.startsWith("SELECT count(*)::int AS total")) {
      return { rows: [{ total: 3, active: 3, critical: 0, resolved: 0 }] };
    }
    if (sql.includes("LIMIT $")) {
      return {
        rows: [{ id: incidentId, title: "Test incident", status: "reported" }],
      };
    }
    return { rows: [] };
  });
});

async function signIn(app: ReturnType<typeof createApp>) {
  const agent = request.agent(app);
  const csrf = await agent.get("/api/auth/csrf");
  expect(csrf.status).toBe(200);
  const login = await agent
    .post("/api/auth/login")
    .set("Origin", origin)
    .set("X-CSRF-Token", csrf.body.data.token)
    .send({ email: "operator@ercs.test", password: "TestPassword123!" });
  expect(login.status).toBe(200);
  return agent;
}

describe("database failure responses", () => {
  it("returns 503 without a CSRF token if the session cannot be saved", async () => {
    fixture.saveError = databaseError();
    const response = await request(createApp()).get("/api/auth/csrf");
    expect(response.status).toBe(503);
    expect(response.body.data).toBeUndefined();
    expect(response.body.error).toMatchObject({ code: "DATABASE_UNAVAILABLE" });
    expect(response.body.error.message).toMatch(/start the local database/i);
    expect(response.headers["retry-after"]).toBe("30");
  });

  it("reports a database outage during login with the same actionable 503", async () => {
    const agent = request.agent(createApp());
    const csrf = await agent.get("/api/auth/csrf");
    fixture.query.mockRejectedValue(databaseError());
    const response = await agent
      .post("/api/auth/login")
      .set("Origin", origin)
      .set("X-CSRF-Token", csrf.body.data.token)
      .send({ email: "operator@ercs.test", password: "TestPassword123!" });
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("DATABASE_UNAVAILABLE");
  });

  it("passes late response errors onward without attempting a second response", () => {
    const error = databaseError();
    const next = vi.fn();
    const status = vi.fn();
    const response = { headersSent: true, status } as unknown as Response;
    requestErrors(error, {} as Request, response, next as NextFunction);
    expect(next).toHaveBeenCalledWith(error);
    expect(status).not.toHaveBeenCalled();
  });

  it("recognizes nested connection failures without exposing database details", async () => {
    fixture.query.mockRejectedValue(
      new AggregateError([databaseError()], "failed"),
    );
    const response = await request(createApp()).get("/api/health/ready");
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("DATABASE_UNAVAILABLE");
    expect(JSON.stringify(response.body)).not.toContain("ECONNREFUSED");
  });
});

describe("authenticated incident router integration", () => {
  it("rejects anonymous reads without querying incident records", async () => {
    const app = createApp();
    for (const path of [
      "/api/incidents",
      "/api/incidents/summary",
      `/api/incidents/${incidentId}`,
    ]) {
      expect((await request(app).get(path)).status).toBe(401);
    }
    expect(fixture.query).not.toHaveBeenCalled();
  });

  it("returns paginated records and applies filters through the domain API", async () => {
    const agent = await signIn(createApp());
    fixture.query.mockClear();
    const response = await agent.get(
      "/api/incidents?page=2&pageSize=1&severity=high",
    );
    expect(response.status).toBe(200);
    expect(response.body.meta).toEqual({ total: 3, page: 2, pageSize: 1 });
    expect(response.body.data).toEqual([
      { id: incidentId, title: "Test incident", status: "reported" },
    ]);
    expect(response.body.incidents).toBeUndefined();
    const query = fixture.query.mock.calls.find(([sql]) =>
      sql.includes("LIMIT $"),
    );
    expect(query?.[0]).toContain("i.severity=$1");
    expect(query?.[1]).toEqual(["high", 1, 1]);
  });

  it("routes summary to aggregate queries rather than treating summary as an id", async () => {
    const agent = await signIn(createApp());
    const response = await agent.get("/api/incidents/summary");
    expect(response.status).toBe(200);
    expect(response.body.data.counts.total).toBe(3);
    expect(response.body.data.distribution).toEqual([]);
  });

  it("enforces viewer mutation permissions and leaves incidents undeletable", async () => {
    fixture.role = "viewer";
    const agent = await signIn(createApp());
    const csrf = await agent.get("/api/auth/csrf");
    fixture.query.mockClear();
    for (const [method, path, expected] of [
      ["post", "/api/incidents", 403],
      ["patch", `/api/incidents/${incidentId}`, 403],
      ["delete", `/api/incidents/${incidentId}`, 404],
    ] as const) {
      const response = await agent[method](path)
        .set("Origin", origin)
        .set("X-CSRF-Token", csrf.body.data.token)
        .send({ title: "Not allowed" });
      expect(response.status).toBe(expected);
    }
    expect(
      fixture.query.mock.calls.every(([sql]) => sql.startsWith("SELECT")),
    ).toBe(true);
  });
});
