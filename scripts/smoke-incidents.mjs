import assert from "node:assert/strict";

const base = new URL(process.env.ERCS_API_URL ?? "http://127.0.0.1:8080/api/");
if (
  process.env.ERCS_TEST_MUTATIONS !== "1" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
) {
  throw new Error("Use a disposable loopback database/API and explicitly set ERCS_TEST_MUTATIONS=1.");
}

const email = process.env.ERCS_SMOKE_EMAIL;
const password = process.env.ERCS_SMOKE_PASSWORD;
if (!email || !password) {
  throw new Error("Set ERCS_SMOKE_EMAIL and ERCS_SMOKE_PASSWORD to a disposable administrator account.");
}

const cookies = new Map();
let csrfToken = "";

function storeCookies(response) {
  for (const header of response.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split(";");
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute))) {
      cookies.delete(name);
    } else {
      cookies.set(name, value);
    }
  }
}

async function request(resource, method = "GET", body, extraHeaders = {}) {
  const headers = new Headers(extraHeaders);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (cookies.size) {
    headers.set("Cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
  }
  const response = await fetch(new URL(resource, base), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "include",
  });
  storeCookies(response);
  return response;
}

async function refreshCsrf() {
  const response = await request("auth/csrf");
  assert.equal(response.status, 200, "CSRF token endpoint should be available");
  const result = await response.json();
  assert.equal(typeof result.data?.token, "string");
  csrfToken = result.data.token;
}

async function call(resource, method = "GET", body) {
  const headers = {};
  if (!["GET", "HEAD"].includes(method)) {
    if (!csrfToken) await refreshCsrf();
    headers["X-CSRF-Token"] = csrfToken;
  }
  return request(resource, method, body, headers);
}

async function signIn() {
  await refreshCsrf();
  const response = await request(
    "auth/login",
    "POST",
    { email, password, remember: false },
    { "X-CSRF-Token": csrfToken },
  );
  assert.equal(response.status, 200, "smoke account should sign in successfully");
  const result = await response.json();
  assert.equal(typeof result.data?.id, "string");
  csrfToken = "";
  await refreshCsrf();
  assert.equal((await call("auth/me")).status, 200);
}

let id;
try {
  assert.equal((await request("health")).status, 200);
  assert.equal((await request("db-health")).status, 200);
  await signIn();

  const list = await call("incidents");
  assert.equal(list.status, 200);
  assert.ok(Array.isArray((await list.json()).incidents));

  const invalid = await call("incidents", "POST", {});
  assert.equal(invalid.status, 400);
  assert.ok(Array.isArray((await invalid.json()).errors));

  const created = await call("incidents", "POST", {
    title: "Disposable integration incident " + Date.now(),
    description: "Actual ERCS API contract verification.",
    incident_type: "integration-test",
    severity: "medium",
    status: "reported",
    location: "Disposable local verification database",
    latitude: 6.9271,
    longitude: 79.8612,
  });
  assert.equal(created.status, 201);
  const record = (await created.json()).incident;
  id = record.id;
  assert.ok(Number.isInteger(Number(id)));

  const read = await call("incidents/" + id);
  assert.equal(read.status, 200);
  assert.equal(String((await read.json()).incident.id), String(id));

  const patched = await call("incidents/" + id, "PATCH", { status: "responding" });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).incident.status, "responding");

  const deleted = await call("incidents/" + id, "DELETE");
  assert.equal(deleted.status, 204);
  assert.equal((await call("incidents/" + id)).status, 404);
  id = undefined;
  console.log("PASS: API health, PostgreSQL health, sign-in, CSRF, authenticated incident CRUD, and validation.");
} finally {
  if (id !== undefined) await call("incidents/" + id, "DELETE");
}
