/* AI access tests: API keys, permissions, tools, MCP, the change log, undo and the live feed. In-memory database. */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { COOKIE_NAME, createToken } from "../src/auth/sessions.js";
import { fingerprint } from "../src/ai/keys.js";

/* ---------------------------------------------------------------- a small in-memory Supabase stand-in */

function memoryDb(tables) {
  const nextId = {};
  const idFor = (table) => {
    nextId[table] ??= Math.max(0, ...tables[table].map((row) => Number(row.id) || 0)) + 1;
    return nextId[table]++;
  };
  const field = (row, column) => {
    const [base, key] = column.split(/->>?/);
    if (key === undefined) return row[base];
    const value = typeof row[base] === "string" ? JSON.parse(row[base]) : row[base];
    return value?.[key];
  };
  const like = (pattern, flags) => new RegExp(`^${String(pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`, flags);
  const tests = {
    eq: (a, b) => String(a) === String(b), neq: (a, b) => String(a) !== String(b),
    gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b,
    in: (a, list) => list.map(String).includes(String(a)), is: (a, b) => (a ?? null) === b,
    like: (a, p) => like(p, "").test(String(a ?? "")), ilike: (a, p) => like(p, "i").test(String(a ?? "")),
  };
  const clone = (value) => JSON.parse(JSON.stringify(value));

  return {
    tables,
    from(table) {
      const state = { filters: [], order: null, limit: null, range: null, single: false, write: null, returning: false, cols: "*", count: false, head: false };
      const run = () => {
        if (!tables[table]) return { data: null, error: { code: "PGRST205", message: `Could not find the table public.${table}` } };
        const rows = tables[table];
        const match = (row) => state.filters.every(([op, column, value]) => tests[op](field(row, column), value));
        let out;
        if (state.write?.kind === "insert") {
          const list = (Array.isArray(state.write.rows) ? state.write.rows : [state.write.rows]).map((row) => ({ ...clone(row), id: row.id ?? idFor(table) }));
          if (list.some((row) => rows.some((existing) => String(existing.id) === String(row.id)))) return { data: null, error: { code: "23505", message: `duplicate key ${table}_pkey` } };
          rows.push(...list);
          out = list;
        } else if (state.write?.kind === "update") {
          out = rows.filter(match);
          out.forEach((row) => Object.assign(row, clone(state.write.patch)));
        } else if (state.write?.kind === "delete") {
          out = rows.filter(match);
          tables[table] = rows.filter((row) => !match(row));
        } else {
          out = rows.filter(match);
        }
        if (!state.write) {
          if (state.order) out = out.slice().sort((a, b) => (a[state.order.column] > b[state.order.column] ? 1 : -1) * (state.order.ascending ? 1 : -1));
          const total = out.length;
          if (state.range) out = out.slice(state.range[0], state.range[1] + 1);
          if (state.limit != null) out = out.slice(0, state.limit);
          if (state.head) return { data: null, count: total, error: null };
          out = clone(out);
          if (state.cols !== "*") out = out.map((row) => Object.fromEntries(state.cols.split(",").map((c) => [c, row[c]])));
          if (state.single) return { data: out[0] || null, count: null, error: null };
          return { data: out, count: state.count ? total : null, error: null };
        }
        const data = state.returning ? clone(out) : null;
        return { data: state.single ? data?.[0] || null : data, count: null, error: null };
      };
      const builder = {
        select(cols = "*", opts = {}) { if (state.write) state.returning = true; else { state.cols = cols; state.count = Boolean(opts.count); state.head = Boolean(opts.head); } return builder; },
        insert(rows) { state.write = { kind: "insert", rows }; return builder; },
        update(patch) { state.write = { kind: "update", patch }; return builder; },
        delete() { state.write = { kind: "delete" }; return builder; },
        order(column, { ascending = true } = {}) { state.order = { column, ascending }; return builder; },
        limit(n) { state.limit = n; return builder; },
        range(from, to) { state.range = [from, to]; return builder; },
        maybeSingle() { state.single = true; return builder; },
        then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
      };
      for (const op of Object.keys(tests)) builder[op] = (column, value) => { state.filters.push([op, column, value]); return builder; };
      return builder;
    },
  };
}

/* ---------------------------------------------------------------- setup */

const config = {
  corsOrigins: ["http://localhost:5173"], jsonLimit: "1mb", authSecret: "y".repeat(40), sessionHours: 12,
  adminUsername: "admin", adminPassword: "", aiEnabled: true, aiAllowHttp: false,
};

const KEYS = {
  read: `ftk_${"r".repeat(43)}`,
  write: `ftk_${"w".repeat(43)}`,
  full: `ftk_${"f".repeat(43)}`,
  off: `ftk_${"o".repeat(43)}`,
  expired: `ftk_${"e".repeat(43)}`,
  orphan: `ftk_${"x".repeat(43)}`,
};

const T0 = "2026-11-01T10:00:00.000Z";
let db;
let server;
let base;
let currentConfig = config;

function seed() {
  const keyRow = (id, name, key, access, extra = {}) => ({ id, name, key_prefix: key.slice(0, 12), key_hash: fingerprint(key), access, active: true, expires_at: null, created_by: 1, ...extra });
  return {
    app_users: [
      { id: 1, username: "admin", display_name: "Admin", role: "admin", active: true, session_version: 0 },
      { id: 2, username: "sam", display_name: "Sam", role: "user", active: true, session_version: 0 },
      { id: 3, username: "gone", display_name: "Gone", role: "admin", active: false, session_version: 0 },
    ],
    api_keys: [
      keyRow(1, "Reader", KEYS.read, "read"),
      keyRow(2, "Claude", KEYS.write, "write"),
      keyRow(3, "Local AI", KEYS.full, "full"),
      keyRow(4, "Off", KEYS.off, "full", { active: false }),
      keyRow(5, "Old", KEYS.expired, "full", { expires_at: "2020-01-01T00:00:00Z" }),
      keyRow(6, "Orphan", KEYS.orphan, "full", { created_by: 3 }),
    ],
    api_changes: [],
    franchisees: [{ id: 7, name: "Jane Doe", updated_at: T0 }],
    stores: [
      { id: 100, num: "12345", franchisee_id: 7, store_status: "Open", closed: false, platforms: { ue: "Onboarded", dd: "Not enrolled" }, notes: [], phone: "555", updated_at: T0 },
      { id: 101, num: "22222", franchisee_id: 7, store_status: "Open", closed: false, platforms: {}, notes: [], updated_at: T0 },
    ],
    staff: [],
    issues: [{ id: 50, issue_no: 12, store_num: "12345", franchisee_id: 7, title: "Menu missing", status: "Pending", action_taken: "", history: [{ ts: T0, kind: "created", status: "Pending" }], updated_at: T0 }],
    onboarding: [{ id: 60, store_num: "12345", platform: "dd", status: "Not enrolled", history: [], last_update: "", updated_at: T0 }],
    call_logs: [],
    walmart: [],
    coverage_snapshots: [],
    app_settings: [{ key: "secret_setting", value: "x" }],
  };
}

const cookieFor = (id) => `${COOKIE_NAME}=${createToken({ id, sessionVersion: 0 }, config.authSecret, 12)}`;

async function call(path, { method = "GET", key, cookie, body, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

const tool = (name, args, key = KEYS.full) => call(`/api/ai/v1/tools/${name}`, { method: "POST", key, body: args });
const mcp = (message, key = KEYS.full) => call("/api/mcp", { method: "POST", key, body: { jsonrpc: "2.0", ...message }, headers: { Accept: "application/json, text/event-stream" } });

before(async () => {
  const app = (await import("express")).default();
  // One server whose app is rebuilt per test (so config changes and fresh rate limits apply).
  let inner = null;
  app.use((req, res, next) => inner(req, res, next));
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://localhost:${server.address().port}`;
  globalThis.__setInner = (handler) => { inner = handler; };
});

beforeEach(() => {
  db = memoryDb(seed());
  currentConfig = config;
  globalThis.__setInner(createApp({ db, config: currentConfig }));
});

after(() => server.close());

/* ---------------------------------------------------------------- keys */

describe("API keys", () => {
  it("refuses requests without a key, with a malformed key and with an unknown key", async () => {
    assert.equal((await call("/api/ai/v1/tools")).status, 401);
    assert.equal((await call("/api/ai/v1/tools", { key: "abc" })).status, 401);
    assert.equal((await call("/api/ai/v1/tools", { key: `ftk_${"z".repeat(43)}` })).status, 401);
    assert.equal((await call("/api/ai/v1/tools", { headers: { Authorization: KEYS.full } })).status, 401, "needs the Bearer scheme");
  });

  it("refuses a turned-off key, an expired key, and a key whose admin was turned off", async () => {
    assert.match((await call("/api/ai/v1/tools", { key: KEYS.off })).body.error.message, /turned off/);
    assert.match((await call("/api/ai/v1/tools", { key: KEYS.expired })).body.error.message, /expired/);
    assert.equal((await call("/api/ai/v1/tools", { key: KEYS.orphan })).status, 401);
  });

  it("does not accept the login cookie in place of a key, nor a key in place of the login", async () => {
    assert.equal((await call("/api/ai/v1/tools", { cookie: cookieFor(1) })).status, 401);
    assert.equal((await call("/api/tables/stores", { key: KEYS.full })).status, 401);
    assert.equal((await call("/api/ai-access/keys", { key: KEYS.full })).status, 401);
  });

  it("locks out an address after 20 wrong keys", async () => {
    for (let i = 0; i < 20; i += 1) await call("/api/ai/v1/tools", { key: `ftk_${String(i).padStart(43, "q")}` });
    const locked = await call("/api/ai/v1/tools", { key: KEYS.full });
    assert.equal(locked.status, 429);
  });

  it("the emergency switch turns every key off", async () => {
    globalThis.__setInner(createApp({ db, config: { ...config, aiEnabled: false } }));
    assert.equal((await call("/api/ai/v1/tools", { key: KEYS.full })).status, 503);
  });

  it("refuses keys over plain http except from this computer", async () => {
    assert.equal((await call("/api/ai/v1/tools", { key: KEYS.full })).status, 200, "localhost is allowed");
    // Without a configured proxy, forwarded headers are ignored (can't fake https or an address).
    const faked = await call("/api/ai/v1/tools", { key: KEYS.full, headers: { "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "http" } });
    assert.equal(faked.status, 200, "still judged by the real connection");
    // Behind a proxy, every request comes from the proxy, so only https counts.
    globalThis.__setInner(createApp({ db, config: { ...config, trustProxy: true } }));
    const remote = await call("/api/ai/v1/tools", { key: KEYS.full, headers: { "X-Forwarded-For": "203.0.113.9" } });
    assert.equal(remote.status, 403);
    const proxied = await call("/api/ai/v1/tools", { key: KEYS.full, headers: { "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https" } });
    assert.equal(proxied.status, 200);
  });

  it("refuses calls made by other websites in a browser", async () => {
    const response = await call("/api/ai/v1/tools", { key: KEYS.full, headers: { Origin: "https://evil.example" } });
    assert.equal(response.status, 403);
  });
});

describe("login guessing (protects the admins who make keys)", () => {
  it("locks a username after 20 wrong passwords even when the guesser keeps changing address", async () => {
    globalThis.__setInner(createApp({ db, config: { ...config, trustProxy: true } }));
    const login = (ip) => call("/api/auth/login", { method: "POST", body: { username: "admin", password: "wrong-guess" }, headers: { "X-Forwarded-For": ip, Origin: "http://localhost:5173" } });
    for (let i = 0; i < 20; i += 1) assert.equal((await login(`198.51.100.${i}`)).status, 401);
    assert.equal((await login("198.51.100.200")).status, 429);
  });

  it("ignores forged addresses when no proxy is configured", async () => {
    const login = (ip) => call("/api/auth/login", { method: "POST", body: { username: "admin", password: "wrong-guess" }, headers: { "X-Forwarded-For": ip } });
    for (let i = 0; i < 5; i += 1) await login(`198.51.100.${i}`);
    assert.equal((await login("198.51.100.99")).status, 429, "all from the same real address");
  });
});

describe("admin key management", () => {
  it("only admins manage keys", async () => {
    assert.equal((await call("/api/ai-access/keys", { cookie: cookieFor(2) })).status, 403);
    assert.equal((await call("/api/ai-access/keys")).status, 401);
  });

  it("makes a key that works at once; only its fingerprint is stored and the list never shows it", async () => {
    const made = await call("/api/ai-access/keys", { method: "POST", cookie: cookieFor(1), body: { name: "Test AI", access: "read", expiresInDays: 30 } });
    assert.equal(made.status, 201);
    assert.match(made.body.key, /^ftk_[A-Za-z0-9_-]{43}$/);
    const stored = db.tables.api_keys.find((row) => row.name === "Test AI");
    assert.equal(stored.key_hash, fingerprint(made.body.key));
    assert.ok(!JSON.stringify(db.tables.api_keys).includes(made.body.key), "the key itself is not stored");
    assert.ok(stored.expires_at);
    const list = await call("/api/ai-access/keys", { cookie: cookieFor(1) });
    assert.ok(!JSON.stringify(list.body).includes(made.body.key));
    assert.ok(!JSON.stringify(list.body).includes(stored.key_hash));
    assert.equal((await call("/api/ai/v1/tools", { key: made.body.key })).status, 200);
  });

  it("turning a key off stops it at once", async () => {
    await call("/api/ai-access/keys/3", { method: "PATCH", cookie: cookieFor(1), body: { active: false } });
    assert.equal((await call("/api/ai/v1/tools", { key: KEYS.full })).status, 401);
  });

  it("checks names, access levels and expiry", async () => {
    const post = (body) => call("/api/ai-access/keys", { method: "POST", cookie: cookieFor(1), body });
    assert.equal((await post({ name: "", access: "read" })).status, 400);
    assert.equal((await post({ name: "x", access: "admin" })).status, 400);
    assert.equal((await post({ name: "x", access: "read", expiresInDays: -5 })).status, 400);
  });
});

/* ---------------------------------------------------------------- permissions and tables */

describe("permissions", () => {
  it("a read key sees only reading tools and can't change anything", async () => {
    const list = await call("/api/ai/v1/tools", { key: KEYS.read });
    const names = list.body.tools.map((t) => t.name);
    assert.deepEqual(names.sort(), ["describe_data", "get_record", "query_records"]);
    const refused = await tool("update_issue", { id: 50, status: "Resolved" }, KEYS.read);
    assert.equal(refused.status, 403);
    assert.equal(db.tables.issues[0].status, "Pending");
  });

  it("a write key can't delete", async () => {
    const refused = await tool("delete_records", { table: "stores", ids: [100] }, KEYS.write);
    assert.equal(refused.status, 403);
    assert.equal(db.tables.stores.length, 2);
  });

  it("never reaches accounts, keys, the change log or settings", async () => {
    for (const table of ["app_users", "api_keys", "api_changes", "app_settings"]) {
      const response = await tool("query_records", { table });
      assert.equal(response.status, 400, table);
      const one = await tool("get_record", { table, id: 1 });
      assert.equal(one.status, 400, table);
    }
  });

  it("coverage snapshots are read only", async () => {
    assert.equal((await tool("add_records", { table: "coverage_snapshots", rows: [{ day: "2026-11-01" }] })).status, 400);
  });

  it("rejects unknown arguments, wrong types and column names that aren't plain", async () => {
    assert.equal((await tool("query_records", { table: "stores", sql: "drop table stores" })).status, 400);
    assert.equal((await tool("query_records", { table: "stores", limit: 5000 })).status, 400);
    assert.equal((await tool("query_records", { table: "stores", filters: [{ column: "num;drop", value: 1 }] })).status, 400);
    assert.equal((await tool("query_records", { table: "stores", columns: "num,(select 1)" })).status, 400);
    assert.equal((await tool("update_record", { table: "stores", id: 100, changes: { "bad col": 1 } })).status, 400);
  });

  it("refuses PostgREST's reserved words as filter columns, and quotes in filter values and store numbers", async () => {
    for (const column of ["select", "or", "order", "limit", "and", "not"]) {
      assert.equal((await tool("query_records", { table: "stores", filters: [{ column, value: "x" }] })).status, 400, column);
    }
    assert.equal((await tool("query_records", { table: "stores", filters: [{ column: "num", op: "in", value: ['a",b'] }] })).status, 400);
    assert.equal((await tool("query_records", { table: "stores", filters: [{ column: "num", value: "x".repeat(501) }] })).status, 400);
    assert.equal((await tool("log_issue", { store_nums: ['12345",x'], title: "t" })).status, 400);
    assert.equal((await tool("set_store_platform", { store_num: "1(2)", platform: "ue", status: "Onboarded" })).status, 400);
  });
});

/* ---------------------------------------------------------------- reading */

describe("reading", () => {
  it("describes the data with columns and allowed values", async () => {
    const response = await tool("describe_data", {}, KEYS.read);
    assert.equal(response.status, 200);
    assert.ok(response.body.tables.stores.columns.includes("num"));
    assert.equal(response.body.yourAccess.delete, false);
    assert.ok(!("app_users" in response.body.tables));
  });

  it("queries with filters, a JSON field, paging and a total", async () => {
    const response = await tool("query_records", { table: "stores", filters: [{ column: "platforms->>ue", op: "eq", value: "Onboarded" }] }, KEYS.read);
    assert.deepEqual(response.body.rows.map((row) => row.num), ["12345"]);
    assert.equal(response.body.total, 1);
    const search = await tool("query_records", { table: "franchisees", filters: [{ column: "name", op: "ilike", value: "%doe%" }] }, KEYS.read);
    assert.equal(search.body.rows.length, 1);
  });

  it("reads one record, 404 when missing", async () => {
    assert.equal((await tool("get_record", { table: "issues", id: 50 }, KEYS.read)).body.row.issue_no, 12);
    assert.equal((await tool("get_record", { table: "issues", id: 999 }, KEYS.read)).status, 404);
  });
});

/* ---------------------------------------------------------------- writing */

describe("writing", () => {
  it("edits a store, logs the change with before and after, and refuses stale updated_at", async () => {
    const stale = await tool("update_record", { table: "stores", id: 100, changes: { phone: "999" }, updated_at: "2020-01-01T00:00:00Z" }, KEYS.write);
    assert.equal(stale.status, 409);
    const saved = await tool("update_record", { table: "stores", id: 100, changes: { phone: "999", store_status: "Temporarily closed" }, updated_at: T0 }, KEYS.write);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.row.phone, "999");
    assert.equal(saved.body.row.closed, true);
    assert.notEqual(saved.body.row.updated_at, T0);
    const [change] = db.tables.api_changes;
    assert.equal(change.actor, "AI · Claude");
    assert.equal(change.before[0].phone, "555");
    assert.equal(change.after[0].phone, "999");
  });

  it("refuses columns that only actions or the server may set", async () => {
    for (const [table, changes] of [["stores", { num: "99999" }], ["stores", { closed: true }], ["onboarding", { platform: "ue" }], ["onboarding", { store_num: "22222" }], ["walmart", { store_num: "1" }], ["issues", { platforms: "Uber Eats" }], ["issues", { platforms: ["Nope"] }], ["issues", { status: "Resolved" }], ["issues", { history: [] }], ["stores", { platforms: {} }], ["stores", { id: 5 }], ["walmart", { stage: "Exempted" }], ["franchisees", { updated_at: T0 }]]) {
      assert.equal((await tool("update_record", { table, id: 1, changes }, KEYS.write)).status, 400, `${table} ${Object.keys(changes)}`);
    }
  });

  it("refuses script-like text", async () => {
    const response = await tool("update_record", { table: "franchisees", id: 7, changes: { name: "<img src=x onerror=alert(1)>" } }, KEYS.write);
    assert.equal(response.status, 400);
    assert.equal((await tool("log_issue", { store_nums: ["12345"], title: "<script>alert(1)</script>" }, KEYS.write)).status, 400);
    assert.equal(db.tables.franchisees[0].name, "Jane Doe");
  });

  it("adds franchisees with the next free id", async () => {
    const response = await tool("add_records", { table: "franchisees", rows: [{ name: "New Owner" }] }, KEYS.write);
    assert.equal(response.status, 200);
    assert.equal(response.body.rows[0].id, 8);
  });

  it("adds a store with empty platforms and notes", async () => {
    const response = await tool("add_records", { table: "stores", rows: [{ num: "33333", franchisee_id: 7 }] }, KEYS.write);
    assert.equal(response.body.rows[0].platforms.ue, "Not enrolled");
    assert.deepEqual(response.body.rows[0].notes, []);
  });

  it("issues go through log_issue, not add_records", async () => {
    assert.equal((await tool("add_records", { table: "issues", rows: [{ title: "x" }] }, KEYS.write)).status, 400);
  });

  it("update_issue changes the status and adds a history step", async () => {
    const response = await tool("update_issue", { id: 50, status: "Resolved", action: "Menu re-published", updated_at: T0 }, KEYS.write);
    assert.equal(response.status, 200);
    const issue = db.tables.issues[0];
    assert.equal(issue.status, "Resolved");
    assert.equal(issue.action_taken, "Menu re-published");
    assert.equal(issue.history.length, 2);
    assert.deepEqual({ ...issue.history[1], ts: undefined }, { ts: undefined, kind: "update", prev: "Pending", status: "Resolved", action: "Menu re-published", by: "AI · Claude" });
    assert.match(db.tables.api_changes[0].summary, /#12.*Resolved/);
  });

  it("update_issue keeps the rebuilt first step of an issue logged before history existed", async () => {
    db.tables.issues.push({ id: 51, store_num: "12345", title: "Old", status: "Open", action_taken: "", created_at: T0, updated_at: T0 });
    await tool("update_issue", { id: 51, status: "Resolved" }, KEYS.write);
    const history = db.tables.issues[1].history;
    assert.deepEqual(history.map((step) => step.kind), ["created", "update"]);
    assert.equal(history[0].status, "Pending");
    assert.equal(history[1].prev, "Pending");
  });

  it("log_issue for several stores makes one multi-store issue", async () => {
    const response = await tool("log_issue", { store_nums: ["12345", "22222"], title: "Tablet offline", platforms: ["DoorDash"] }, KEYS.write);
    assert.equal(response.body.issues.length, 2);
    assert.ok(response.body.issues[0].group_id);
    assert.equal(response.body.issues[0].group_id, response.body.issues[1].group_id);
    assert.equal((await tool("log_issue", { store_nums: ["99999"], title: "x" }, KEYS.write)).status, 404);
  });

  it("update_onboarding keeps the store's platform status in step", async () => {
    const response = await tool("update_onboarding", { id: 60, status: "Onboarded", note: "Live on DoorDash" }, KEYS.write);
    assert.equal(response.status, 200);
    assert.equal(db.tables.onboarding[0].last_update, "Live on DoorDash");
    assert.equal(db.tables.stores[0].platforms.dd, "Onboarded");
    assert.equal(db.tables.stores[0].platforms.ue, "Onboarded", "other platforms kept");
    assert.deepEqual(db.tables.api_changes.map((c) => c.table_name), ["onboarding", "stores"]);
    assert.equal(new Set(db.tables.api_changes.map((c) => c.op_id)).size, 1, "one request = one operation");
  });

  it("create_onboarding refuses a duplicate and syncs the store", async () => {
    assert.equal((await tool("create_onboarding", { store_num: "12345", platform: "dd" }, KEYS.write)).status, 409);
    const made = await tool("create_onboarding", { store_num: "22222", platform: "gh", status: "Work in Progress" }, KEYS.write);
    assert.equal(made.status, 200);
    assert.equal(db.tables.stores[1].platforms.gh, "Work in Progress");
  });

  it("add_walmart and update_walmart set the store's Walmart status", async () => {
    await tool("add_walmart", { store_nums: ["22222"], stage: "Payment Setup" }, KEYS.write);
    assert.equal(db.tables.stores[1].platforms.wm, "Work in Progress");
    const id = db.tables.walmart[0].id;
    await tool("update_walmart", { id, stage: "Account Created", note: "Done" }, KEYS.write);
    assert.equal(db.tables.stores[1].platforms.wm, "Onboarded");
    assert.equal(db.tables.walmart[0].history.at(-1).to, "Account Created");
  });

  it("adds a store note", async () => {
    await tool("add_store_note", { store_num: "12345", text: "Called owner" }, KEYS.write);
    assert.equal(db.tables.stores[0].notes[0].text, "Called owner");
  });

  it("a full key deletes at most 25 rows, logged for undo", async () => {
    assert.equal((await tool("delete_records", { table: "stores", ids: Array.from({ length: 26 }, (_, i) => i) })).status, 400);
    const response = await tool("delete_records", { table: "issues", ids: [50] });
    assert.equal(response.body.deleted, 1);
    assert.equal(db.tables.issues.length, 0);
    assert.equal(db.tables.api_changes[0].before[0].title, "Menu missing");
  });

  it("deletes stores, franchisees and onboarding by number or text id; undo brings a store back", async () => {
    const store = await tool("delete_records", { table: "stores", ids: ["101"] });
    assert.equal(store.status, 200);
    assert.equal(store.body.deleted, 1);
    assert.deepEqual(db.tables.stores.map((row) => row.id), [100]);
    assert.equal((await tool("delete_records", { table: "onboarding", ids: [60] })).body.deleted, 1);
    assert.equal((await tool("delete_records", { table: "franchisees", ids: [7, 999] })).body.notFound[0], 999);
    assert.equal(db.tables.franchisees.length, 0);
    const storeChange = db.tables.api_changes.find((change) => change.table_name === "stores");
    assert.match(storeChange.actor, /^AI · /);
    assert.equal((await call(`/api/ai-access/activity/${storeChange.id}/undo`, { method: "POST", cookie: cookieFor(1) })).status, 200);
    assert.ok(db.tables.stores.some((row) => row.id === 101));
  });

  it("says plainly when none of the ids exist", async () => {
    const response = await tool("delete_records", { table: "stores", ids: [9999] });
    assert.equal(response.status, 404);
    assert.deepEqual(response.body.error, { message: "No stores with those ids was found", code: "NOT_FOUND" });
  });
});

/* ---------------------------------------------------------------- undo and the live feed */

describe("undo", () => {
  const undo = (id, cookie = cookieFor(1)) => call(`/api/ai-access/activity/${id}/undo`, { method: "POST", cookie });

  it("brings back a deleted record", async () => {
    await tool("delete_records", { table: "issues", ids: [50] });
    const response = await undo(db.tables.api_changes[0].id);
    assert.equal(response.status, 200);
    assert.equal(db.tables.issues[0].title, "Menu missing");
    assert.ok(db.tables.api_changes[0].undone_at);
  });

  it("reverts every change of one request (onboarding + its store)", async () => {
    await tool("update_onboarding", { id: 60, status: "Onboarded" }, KEYS.write);
    await undo(db.tables.api_changes[0].id);
    assert.equal(db.tables.onboarding[0].status, "Not enrolled");
    assert.equal(db.tables.stores[0].platforms.dd, "Not enrolled");
  });

  it("refuses when a teammate changed the record again", async () => {
    await tool("update_record", { table: "stores", id: 100, changes: { phone: "999" } }, KEYS.write);
    db.tables.stores[0].updated_at = "2027-01-01T00:00:00.000Z";
    db.tables.stores[0].phone = "777";
    const response = await undo(db.tables.api_changes[0].id);
    assert.equal(response.status, 409);
    assert.equal(db.tables.stores[0].phone, "777");
  });

  it("is admin only", async () => {
    await tool("delete_records", { table: "issues", ids: [50] });
    assert.equal((await undo(db.tables.api_changes[0].id, cookieFor(2))).status, 403);
  });

  it("two admins pressing Undo together: only one undoes it", async () => {
    await tool("update_issue", { id: 50, status: "Resolved" }, KEYS.write);
    const id = db.tables.api_changes[0].id;
    const [a, b] = await Promise.all([undo(id), undo(id)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(db.tables.issues[0].status, "Pending");
    assert.equal(db.tables.api_changes.filter((c) => c.actor.startsWith("Undo")).length, 1, "restored once");
  });

  it("is refused when sent from another website (cross-site form)", async () => {
    await tool("delete_records", { table: "issues", ids: [50] });
    const id = db.tables.api_changes[0].id;
    const evil = await call(`/api/ai-access/activity/${id}/undo`, { method: "POST", cookie: cookieFor(1), headers: { Origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    const sibling = await call(`/api/ai-access/activity/${id}/undo`, { method: "POST", cookie: cookieFor(1), headers: { "Sec-Fetch-Site": "same-site" } });
    assert.equal(sibling.status, 403);
    const own = await call(`/api/ai-access/activity/${id}/undo`, { method: "POST", cookie: cookieFor(1), headers: { Origin: "http://localhost:5173" } });
    assert.equal(own.status, 200);
  });
});

describe("change log", () => {
  it("tells the AI the change was saved when only the log failed, so it doesn't repeat it", async () => {
    const realFrom = db.from.bind(db);
    db.from = (table) => (table === "api_changes" ? { insert: () => Promise.resolve({ error: { message: "down" } }) } : realFrom(table));
    const response = await tool("update_issue", { id: 50, status: "Resolved" }, KEYS.write);
    assert.equal(response.status, 500);
    assert.match(response.body.error.message, /WAS saved/);
  });
});

describe("live feed", () => {
  it("gives a starting point, then the AI's changes without the row copies", async () => {
    const cookie = cookieFor(2);
    const start = await call("/api/changes", { cookie });
    assert.equal(start.body.latest, 0);
    await tool("update_issue", { id: 50, status: "Work in Progress" }, KEYS.write);
    const feed = await call(`/api/changes?after=${start.body.latest}`, { cookie });
    assert.equal(feed.body.changes.length, 1);
    assert.deepEqual(feed.body.changes[0].rowIds, [50]);
    assert.equal(feed.body.changes[0].table, "issues");
    assert.equal(feed.body.changes[0].before, undefined);
    assert.equal(feed.body.latest, feed.body.changes[0].id);
  });

  it("needs a signed-in user", async () => {
    assert.equal((await call("/api/changes")).status, 401);
    assert.equal((await call("/api/changes", { key: KEYS.full })).status, 401);
  });
});

/* ---------------------------------------------------------------- MCP */

describe("MCP connector", () => {
  it("asks for a key with WWW-Authenticate", async () => {
    const response = await call("/api/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate"), /Bearer/);
  });

  it("initializes, lists tools for the key and calls one", async () => {
    const init = await mcp({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.ok(init.body.result.capabilities.tools);
    assert.equal((await mcp({ method: "notifications/initialized" })).status, 202);

    const list = await mcp({ id: 2, method: "tools/list" }, KEYS.read);
    assert.equal(list.body.result.tools.length, 3);
    assert.equal(list.body.result.tools[0].annotations.readOnlyHint, true);

    const result = await mcp({ id: 3, method: "tools/call", params: { name: "get_record", arguments: { table: "issues", id: 50 } } });
    assert.equal(result.body.result.structuredContent.row.issue_no, 12);
  });

  it("reports refused tool calls as tool errors the AI can read", async () => {
    const result = await mcp({ id: 4, method: "tools/call", params: { name: "delete_records", arguments: { table: "issues", ids: [50] } } }, KEYS.write);
    assert.equal(result.body.result.isError, true);
    assert.match(result.body.result.content[0].text, /may not/);
    assert.equal(db.tables.issues.length, 1);
  });

  it("never runs a tool call sent as a notification (no id), and handles params: null", async () => {
    const sneaky = await mcp({ method: "tools/call", params: { name: "delete_records", arguments: { table: "issues", ids: [50] } } });
    assert.equal(sneaky.status, 202);
    assert.equal(db.tables.issues.length, 1);
    const init = await mcp({ id: 9, method: "initialize", params: null });
    assert.equal(init.status, 200);
    assert.ok(init.body.result.protocolVersion);
    const withId = await mcp({ id: 10, method: "notifications/initialized" });
    assert.equal(withId.body.error.code, -32600);
  });

  it("answers unknown methods with a JSON-RPC error", async () => {
    const result = await mcp({ id: 5, method: "resources/list" });
    assert.equal(result.body.error.code, -32601);
  });
});

/* ---------------------------------------------------------------- sync from source files (website, admins) */

describe("source sync writes", () => {
  const RUN = "0b6f8c2e-3c1a-4d5e-9f00-123456789abc";
  const write = (body, cookie = cookieFor(1), headers = {}) => call("/api/source-sync/write", { method: "POST", cookie, body: { runId: RUN, ...body }, headers });

  it("is admin only and refused from another website", async () => {
    assert.equal((await write({ action: "update", table: "stores", id: 100, patch: { phone: "1" } }, cookieFor(2))).status, 403);
    assert.equal((await write({ action: "update", table: "stores", id: 100, patch: { phone: "1" } }, cookieFor(1), { Origin: "https://evil.example" })).status, 403);
    assert.equal((await call("/api/source-sync/write", { method: "POST", key: KEYS.full, body: { runId: RUN } })).status, 401);
  });

  it("only writes the columns the sync owns", async () => {
    assert.equal((await write({ action: "update", table: "stores", id: 100, patch: { notes: [] } })).status, 400);
    assert.equal((await write({ action: "update", table: "issues", id: 50, patch: { status: "Done" } })).status, 400);
    assert.equal((await write({ action: "update", table: "stores", id: 100, patch: { phone: "1" }, runId: "not-a-uuid" })).status, 400);
  });

  it("updates team-safely and logs the change under the run", async () => {
    assert.equal((await write({ action: "update", table: "stores", id: 100, updatedAt: "2020-01-01T00:00:00Z", patch: { phone: "(213) 555-0001" } })).status, 409);
    const saved = await write({ action: "update", table: "stores", id: 100, updatedAt: T0, patch: { phone: "(213) 555-0001" } });
    assert.equal(saved.status, 200);
    assert.equal(db.tables.stores[0].phone, "(213) 555-0001");
    const entry = db.tables.api_changes.at(-1);
    assert.equal(entry.op_id, RUN);
    assert.equal(entry.actor, "Sync · Admin");
    assert.equal(entry.before[0].phone, "555");
  });

  it("adds franchisees with the next free id, refuses to delete one that still owns a store, and undo reverts the whole run", async () => {
    const added = await write({ action: "insert", table: "franchisees", rows: [{ name: "New Owner", territory: "530", contacts: [], closed: false, notes: "" }] });
    assert.equal(added.status, 201);
    const newId = added.body.rows[0].id;
    assert.equal(newId, 8);
    assert.equal((await write({ action: "update", table: "stores", id: 100, patch: { franchisee_id: newId } })).status, 200);
    const refused = await write({ action: "delete", table: "franchisees", id: 7 });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "STILL_USED");
    assert.equal((await write({ action: "update", table: "stores", id: 101, patch: { franchisee_id: newId } })).status, 200);
    assert.equal((await write({ action: "delete", table: "franchisees", id: 7 })).status, 200);
    assert.ok(!db.tables.franchisees.some((row) => row.id === 7));

    const undo = await call(`/api/ai-access/activity/${db.tables.api_changes[0].id}/undo`, { method: "POST", cookie: cookieFor(1) });
    assert.equal(undo.status, 200);
    assert.deepEqual(db.tables.franchisees.map((row) => row.id), [7]);
    assert.deepEqual(db.tables.stores.map((row) => row.franchisee_id), [7, 7]);
  });
});
