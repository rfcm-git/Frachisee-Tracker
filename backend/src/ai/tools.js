/*
 * The AI's tools. The same list serves the MCP connector (/api/mcp), the REST API (/api/ai/v1/tools/:name)
 * and the OpenAPI description. Each tool: { name, title, description, access, inputSchema, run(ctx, args) }.
 * access: read | write | full (delete). ctx = { db, key, op } (op = { opId, keyId, actor } for the change log).
 */
import { ApiError, badRequest, dbError } from "../errors.js";
import { isColumnName, isSelectList } from "../tables.js";
import { recordChange } from "./changes.js";
import {
  AI_TABLES, GUIDE, ISSUE_PLATFORMS, ISSUE_STATES, OB_PLATFORM_KEYS, OB_STATES, PLATFORM_KEYS, PLATFORM_NAMES,
  PLATFORM_STATES, STORE_STATES, WM_STAGES, WM_STAGE_PLATFORM, isAiTable, lockedColumns, rowLabel,
} from "./schema.js";

const MAX_INSERT = 50;
const MAX_DELETE = 25;
const MAX_QUERY = 1000;
const MAX_TEXT = 20_000;

/* ------------------------------------------------------------------ helpers */

/**
 * The rows of a database answer (throws on a database error). Supabase always includes `count` in the
 * answer (null unless a count was asked for), so `count` must never decide what is returned here.
 */
const check = ({ data, error }) => {
  if (error) throw dbError(error);
  return data;
};

/** Like check, for a query that asked for { count: "exact" }: returns { data, count }. */
const checkWithCount = ({ data, error, count }) => {
  if (error) throw dbError(error);
  return { data, count: count ?? null };
};

const nowIso = () => new Date().toISOString();
const sameTime = (a, b) => (!a && !b) || (a && b && new Date(a).getTime() === new Date(b).getTime());
const conflict = (what) => new ApiError(409, `${what} was changed by someone else since you read it. Read it again, then retry.`, { code: "CONFLICT" });
const notFound = (what) => new ApiError(404, `${what} was not found`, { code: "NOT_FOUND" });
const noneFound = (table) => new ApiError(404, `No ${table} with those ids was found`, { code: "NOT_FOUND" });

/** Script-like text is refused (the website also cleans text before showing it; this is a second guard). */
const UNSAFE_TEXT = /<\s*\/?\s*(script|iframe|object|embed|svg|math|style|link|meta|img|template|form|input|base)\b|\bon[a-z]+\s*=|javascript\s*:|data\s*:\s*text\/html/i;

function checkValues(value, path = "value") {
  if (typeof value === "string") {
    if (value.length > MAX_TEXT) throw badRequest(`${path} is too long (at most ${MAX_TEXT} characters)`);
    if (UNSAFE_TEXT.test(value)) throw badRequest(`${path} contains HTML or script that is not allowed. Use plain text (bold, lists and line breaks are fine).`);
    return;
  }
  if (Array.isArray(value)) { value.forEach((item, index) => checkValues(item, `${path}[${index}]`)); return; }
  if (value && typeof value === "object") Object.entries(value).forEach(([key, item]) => checkValues(item, `${path}.${key}`));
}

function aiTable(table, { write = false } = {}) {
  if (!isAiTable(table)) throw new ApiError(404, `Unknown table: ${table}. Tables: ${Object.keys(AI_TABLES).join(", ")}`, { code: "UNKNOWN_TABLE" });
  if (write && !AI_TABLES[table].write) throw new ApiError(403, `${table} is read only`, { code: "READ_ONLY" });
  return AI_TABLES[table];
}

/** Checks the columns of a row the AI wants to write. */
function checkRowColumns(table, row, what, { allow = [] } = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw badRequest(`${what} must be an object of column: value`);
  const locked = lockedColumns(table).filter((column) => !allow.includes(column));
  for (const column of Object.keys(row)) {
    if (!isColumnName(column)) throw badRequest(`"${column}" is not a column name`);
    if (locked.includes(column)) {
      const why = {
        status: "use the matching update action", stage: "use update_walmart", history: "use the matching action",
        platforms: "use set_store_platform", notes: "use add_store_note", closed: "set store_status instead",
        num: "other records link to it; a person must change it in the website", store_num: "it links to the store; a person must change it in the website",
        platform: "make a new onboarding record instead", issue_no: "it is numbered by the database", group_id: "it groups multi-store records",
      }[column] || "the server sets it";
      throw badRequest(`${table}.${column} can't be set here: ${why}`);
    }
  }
  checkValues(row, what);
}

const getRow = async (db, table, id) => check(await db.from(table).select("*").eq("id", id).maybeSingle()) || null;

async function storeByNum(db, num) {
  return check(await db.from("stores").select("*").eq("num", String(num)).maybeSingle()) || null;
}

/**
 * Team-safe update: only writes when the row still has the updated_at it had when read
 * (and the one the AI passed, if any). Returns the saved row.
 */
async function guardedPatch(db, table, current, patch, expectedUpdatedAt) {
  if (expectedUpdatedAt && !sameTime(expectedUpdatedAt, current.updated_at)) throw conflict(rowLabel(table, current));
  const stamped = "updated_at" in current ? { ...patch, updated_at: nowIso() } : patch;
  let query = db.from(table).update(stamped).eq("id", current.id);
  if (current.updated_at) query = query.eq("updated_at", current.updated_at);
  const rows = check(await query.select());
  if (!rows?.length) throw conflict(rowLabel(table, current));
  return rows[0];
}

const parseJson = (value, fallback) => {
  if (value == null || value === "") return fallback;
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return fallback; }
};
const listOf = (value) => { const list = parseJson(value, []); return Array.isArray(list) ? list : []; };

const OLD_PLATFORM_STATUS = { Active: "Onboarded", Pending: "Work in Progress", Inactive: "Not enrolled", "Not Active": "Not enrolled" };
const normalizePlatformStatus = (value) => { const status = OLD_PLATFORM_STATUS[value] || value; return PLATFORM_STATES.includes(status) ? status : "Not enrolled"; };
const fullPlatforms = (value) => {
  const platforms = parseJson(value, {});
  const source = platforms && typeof platforms === "object" ? platforms : {};
  return Object.fromEntries(PLATFORM_KEYS.map((key) => [key, normalizePlatformStatus(source[key] || "Not enrolled")]));
};

/** Re-reads and merges a store change, retrying when a teammate saved the store at the same moment. */
async function mergeStore(ctx, num, mutate, summary) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const store = await storeByNum(ctx.db, num);
    if (!store) return null;
    const patch = mutate(store);
    if (!patch) return store;
    try {
      const saved = await guardedPatch(ctx.db, "stores", store, patch);
      await recordChange(ctx.db, ctx.op, { action: "update", table: "stores", before: [store], after: [saved], summary: summary(saved) });
      return saved;
    } catch (error) {
      if (error.code !== "CONFLICT" || attempt === 2) throw error;
    }
  }
  return null;
}

/** Sets the same status in each store's delivery platforms (as the website does after an onboarding change). */
async function syncStorePlatform(ctx, num, platform, status) {
  return mergeStore(ctx, num, (store) => {
    const platforms = fullPlatforms(store.platforms);
    if (platforms[platform] === status) return null;
    platforms[platform] = status;
    return { platforms };
  }, (saved) => `Store ${saved.num}: ${PLATFORM_NAMES[platform]} → ${status}`);
}

const oneLine = (value, max = 80) => {
  const text = String(value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const sortedHistory = (row) => listOf(row.history).slice().sort((a, b) => new Date(a.ts) - new Date(b.ts));

const normalizeIssueStatus = (status) => (status === "Open" ? "Pending" : status === "In progress" ? "Work in Progress" : status || "Pending");

/** An issue's steps; issues logged before history existed get their known steps rebuilt (as the website does). */
function issueHistory(issue) {
  const list = sortedHistory(issue);
  if (list.length) return list;
  const changed = issue.action_taken || (issue.updated_at && issue.created_at && Math.abs(new Date(issue.updated_at) - new Date(issue.created_at)) > 60000);
  const out = [{ ts: issue.created_at, kind: "created", status: changed ? null : normalizeIssueStatus(issue.status) }];
  if (changed) out.push({ ts: issue.updated_at || issue.created_at, kind: "update", status: normalizeIssueStatus(issue.status), action: issue.action_taken || "", legacy: true });
  return out;
}

/* ------------------------------------------------------------------ filters */

const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "in", "is"];
/** A column, or a JSON field of one (platforms->>ue). */
/** Query words PostgREST reserves; as filter columns they would add extra query parameters. */
const RESERVED = new Set(["select", "order", "limit", "offset", "or", "and", "not", "on_conflict", "columns"]);
const isFilterColumn = (value) => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*(->>?[A-Za-z0-9_]+)?$/.test(value)
  && !RESERVED.has(value.split("->")[0].toLowerCase());
const MAX_FILTER_TEXT = 500;
/** A filter value: text (no quotes or backslashes, which supabase-js does not escape inside in-lists), number or true/false. */
function checkFilterValue(column, value) {
  if (value === null || typeof value === "number" || typeof value === "boolean") return;
  if (typeof value !== "string") throw badRequest(`Filter ${column} needs a text, number or true/false value`);
  if (value.length > MAX_FILTER_TEXT) throw badRequest(`Filter ${column}: value is too long`);
  if (/["\\]/.test(value)) throw badRequest(`Filter ${column}: quotes and backslashes are not allowed`);
}

function applyFilters(query, filters = []) {
  if (!Array.isArray(filters)) throw badRequest("filters must be a list");
  if (filters.length > 20) throw badRequest("At most 20 filters");
  let next = query;
  for (const filter of filters) {
    const { column, op = "eq", value } = filter || {};
    if (!isFilterColumn(column)) throw badRequest(`Filter column "${column}" is not a column name`);
    if (!FILTER_OPS.includes(op)) throw badRequest(`Filter op must be one of ${FILTER_OPS.join(", ")}`);
    if (op === "in") {
      if (!Array.isArray(value) || value.length > 500) throw badRequest("An in filter needs a list of up to 500 values");
      value.forEach((item) => checkFilterValue(column, item));
      next = next.in(column, value);
    } else if (op === "is") {
      if (![null, true, false].includes(value)) throw badRequest("An is filter takes null, true or false");
      next = next.is(column, value);
    } else {
      if (value === undefined) throw badRequest(`Filter ${column} needs a value`);
      checkFilterValue(column, value);
      next = next[op](column, value);
    }
  }
  return next;
}

/* ------------------------------------------------------------------ schemas */

const tableNames = Object.keys(AI_TABLES);
const writableTables = tableNames.filter((name) => AI_TABLES[name].write);
const str = (description, extra = {}) => ({ type: "string", description, ...extra });
/** Store numbers: letters, digits, space, dash, underscore (no quotes or brackets that could bend a database filter). */
const STORE_NUM = { type: "string", pattern: "^[A-Za-z0-9 _-]{1,40}$", description: "Store number" };
const updatedAtArg = str("The record's updated_at from when you read it. The change is refused if someone changed it since.");
const idArg = { type: ["integer", "string"], description: "The record's id" };

/* ------------------------------------------------------------------ tools */

export const TOOLS = [
  {
    name: "describe_data",
    title: "Describe the data",
    access: "read",
    description: "Start here. Lists the tables you can use, what each one holds, its columns, the allowed status values, what this key may do, and how to make changes safely.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run({ db, key }) {
      const tables = {};
      await Promise.all(tableNames.map(async (name) => {
        const info = AI_TABLES[name];
        const { data, error } = await db.from(name).select("*").limit(1);
        tables[name] = {
          about: info.about,
          canChange: info.write && key.access !== "read",
          ...(info.locked ? { changedOnlyByActions: info.locked } : {}),
          ...(info.insertVia ? { addWith: info.insertVia } : {}),
          columns: error ? [] : Object.keys(data?.[0] || {}),
          ...(error ? { unavailable: error.message } : {}),
        };
      }));
      return {
        guide: GUIDE,
        yourAccess: { read: true, addAndEdit: key.access !== "read", delete: key.access === "full" },
        values: {
          platforms: PLATFORM_NAMES, platformStatuses: PLATFORM_STATES, storeStatuses: STORE_STATES,
          issueStatuses: ISSUE_STATES, issuePlatforms: ISSUE_PLATFORMS, onboardingPlatforms: OB_PLATFORM_KEYS,
          onboardingStatuses: OB_STATES, walmartStages: WM_STAGES,
        },
        tables,
      };
    },
  },
  {
    name: "query_records",
    title: "Find records",
    access: "read",
    description: "Reads rows from one table with optional filters, sorting and paging. Returns { rows, total, limit, offset }. Example filter: { column: \"status\", op: \"eq\", value: \"Pending\" }. ilike with % does a case-insensitive search, e.g. { column: \"name\", op: \"ilike\", value: \"%smith%\" }. JSON fields work too: { column: \"platforms->>ue\", op: \"eq\", value: \"Onboarded\" }.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: tableNames },
        filters: {
          type: "array", maxItems: 20, description: "All filters must match.",
          items: { type: "object", properties: { column: { type: "string" }, op: { type: "string", enum: FILTER_OPS }, value: {} }, required: ["column"], additionalProperties: false },
        },
        columns: str("Comma-separated columns to return (default: all)"),
        order_by: str("Column to sort by"),
        descending: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: MAX_QUERY, description: `Rows to return (default 100, at most ${MAX_QUERY})` },
        offset: { type: "integer", minimum: 0, description: "Rows to skip (for paging)" },
      },
      required: ["table"],
      additionalProperties: false,
    },
    async run({ db }, { table, filters, columns = "*", order_by: orderBy, descending = false, limit = 100, offset = 0 }) {
      aiTable(table);
      const select = columns.replace(/\s+/g, "");
      if (!isSelectList(select)) throw badRequest("columns must be * or a comma-separated list of column names");
      let query = applyFilters(db.from(table).select(select, { count: "exact" }), filters);
      if (orderBy) {
        if (!isColumnName(orderBy)) throw badRequest("order_by must be a column name");
        query = query.order(orderBy, { ascending: !descending });
      } else query = query.order("id", { ascending: true });
      const { data, count } = checkWithCount(await query.range(offset, offset + limit - 1));
      return { table, rows: data || [], total: count ?? null, limit, offset };
    },
  },
  {
    name: "get_record",
    title: "Read one record",
    access: "read",
    description: "Reads one row by id (with its updated_at, which you pass back when you change it).",
    inputSchema: { type: "object", properties: { table: { type: "string", enum: tableNames }, id: idArg }, required: ["table", "id"], additionalProperties: false },
    async run({ db }, { table, id }) {
      aiTable(table);
      const row = await getRow(db, table, id);
      if (!row) throw notFound(`${AI_TABLES[table].label} ${id}`);
      return { table, row };
    },
  },
  {
    name: "add_records",
    title: "Add records",
    access: "write",
    description: `Adds up to ${MAX_INSERT} rows to franchisees, stores, staff or call_logs (issues, onboarding and Walmart have their own add actions). Leave out id, created_at and updated_at. Returns the saved rows.`,
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: writableTables },
        rows: { type: "array", minItems: 1, maxItems: MAX_INSERT, items: { type: "object" } },
      },
      required: ["table", "rows"],
      additionalProperties: false,
    },
    async run(ctx, { table, rows }) {
      const info = aiTable(table, { write: true });
      if (info.insertVia) throw badRequest(`Add ${table} with ${info.insertVia}`);
      // A new store needs its number; after that the number is locked (other records link to it).
      rows.forEach((row, index) => checkRowColumns(table, row, `rows[${index}]`, { allow: table === "stores" ? ["num"] : [] }));
      if (table === "stores" && rows.some((row) => !/^[A-Za-z0-9 _-]{1,40}$/.test(String(row.num ?? "")))) throw badRequest("Every store needs num (the store number): letters, digits, space, dash or underscore");
      let prepared = rows;
      if (table === "stores") {
        prepared = rows.map((row) => ({ store_status: "Open", closed: false, gbp: "", ...row, platforms: fullPlatforms({}), notes: [] }));
        if (prepared.some((row) => row.num === undefined || row.num === "")) throw badRequest("Every store needs num (the store number)");
      }
      let saved;
      if (info.nextIds) saved = await insertWithNextIds(ctx.db, table, prepared);
      else saved = check(await ctx.db.from(table).insert(prepared).select()) || [];
      await recordChange(ctx.db, ctx.op, { action: "insert", table, after: saved, summary: `Added ${saved.map((row) => rowLabel(table, row)).join(", ")}` });
      return { table, rows: saved };
    },
  },
  {
    name: "update_record",
    title: "Edit a record",
    access: "write",
    description: "Changes some columns of one row (franchisee or store details, staff, call logs, issue titles…). Pass updated_at from when you read the row. Statuses, stages, history, store platforms and store notes are changed with their actions instead.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: writableTables },
        id: idArg,
        changes: { type: "object", description: "column: new value" },
        updated_at: updatedAtArg,
      },
      required: ["table", "id", "changes"],
      additionalProperties: false,
    },
    async run(ctx, { table, id, changes, updated_at: updatedAt }) {
      aiTable(table, { write: true });
      checkRowColumns(table, changes, "changes");
      if (!Object.keys(changes).length) throw badRequest("changes is empty");
      const patch = { ...changes };
      if (table === "issues" && "platforms" in patch && !(Array.isArray(patch.platforms) && patch.platforms.every((item) => ISSUE_PLATFORMS.includes(item)))) {
        throw badRequest(`issues.platforms must be a list from: ${ISSUE_PLATFORMS.join(", ")}`);
      }
      if (table === "stores" && "store_status" in patch) {
        if (!STORE_STATES.includes(patch.store_status)) throw badRequest(`store_status must be one of ${STORE_STATES.join(", ")}`);
        patch.closed = patch.store_status !== "Open";
      }
      const current = await getRow(ctx.db, table, id);
      if (!current) throw notFound(`${AI_TABLES[table].label} ${id}`);
      const saved = await guardedPatch(ctx.db, table, current, patch, updatedAt);
      const what = Object.keys(changes).join(", ");
      await recordChange(ctx.db, ctx.op, { action: "update", table, before: [current], after: [saved], summary: `Edited ${rowLabel(table, saved)}: ${what}` });
      return { table, row: saved };
    },
  },
  {
    name: "delete_records",
    title: "Delete records",
    access: "full",
    description: `Deletes up to ${MAX_DELETE} rows of one table by id. Only with the person's clear go-ahead. Deleting a store or franchisee does not delete its issues, onboarding or call logs. An admin can undo it from the website.`,
    inputSchema: {
      type: "object",
      properties: { table: { type: "string", enum: writableTables }, ids: { type: "array", minItems: 1, maxItems: MAX_DELETE, items: idArg } },
      required: ["table", "ids"],
      additionalProperties: false,
    },
    async run(ctx, { table, ids }) {
      aiTable(table, { write: true });
      const before = check(await ctx.db.from(table).select("*").in("id", ids)) || [];
      if (!before.length) throw noneFound(table);
      const gone = check(await ctx.db.from(table).delete().in("id", before.map((row) => row.id)).select()) || [];
      await recordChange(ctx.db, ctx.op, { action: "delete", table, before: gone, summary: `Deleted ${gone.map((row) => rowLabel(table, row)).join(", ")}` });
      const missing = ids.filter((id) => !gone.some((row) => String(row.id) === String(id)));
      return { table, deleted: gone.length, ...(missing.length ? { notFound: missing } : {}) };
    },
  },
  {
    name: "log_issue",
    title: "Log an issue",
    access: "write",
    description: "Logs a 3PD issue for one or more stores (several stores become one multi-store issue), or a General issue for a franchisee when no store is given.",
    inputSchema: {
      type: "object",
      properties: {
        store_nums: { type: "array", minItems: 1, maxItems: 50, items: STORE_NUM, description: "Store numbers" },
        franchisee_id: { type: "integer", description: "For a General issue (no store)" },
        title: str("What the issue is", { minLength: 1, maxLength: 5000 }),
        status: { type: "string", enum: ISSUE_STATES, description: "Default Pending" },
        platforms: { type: "array", items: { type: "string", enum: ISSUE_PLATFORMS } },
      },
      required: ["title"],
      additionalProperties: false,
    },
    async run(ctx, { store_nums: storeNums, franchisee_id: franchiseeId, title, status = "Pending", platforms = [] }) {
      checkValues(title, "title");
      const ts = nowIso();
      const base = { title, status, platforms, action_taken: "", notes: "", created_at: ts, updated_at: ts, history: [{ ts, kind: "created", status, by: ctx.op.actor }] };
      let records;
      if (storeNums?.length) {
        const nums = [...new Set(storeNums.map(String))];
        const stores = check(await ctx.db.from("stores").select("num,franchisee_id").in("num", nums)) || [];
        const missing = nums.filter((num) => !stores.some((store) => String(store.num) === num));
        if (missing.length) throw notFound(`Store ${missing.join(", ")}`);
        const groupId = nums.length > 1 ? `G${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` : undefined;
        records = nums.map((num) => ({ ...base, store_num: num, franchisee_id: stores.find((store) => String(store.num) === num).franchisee_id ?? null, ...(groupId ? { group_id: groupId } : {}) }));
      } else {
        if (!franchiseeId) throw badRequest("Give store_nums, or franchisee_id for a General issue");
        if (!(await getRow(ctx.db, "franchisees", franchiseeId))) throw notFound(`Franchisee ${franchiseeId}`);
        records = [{ ...base, store_num: null, franchisee_id: franchiseeId }];
      }
      let result = await ctx.db.from("issues").insert(records).select();
      // Databases where store_num is required keep General issues as an empty store number (as the website does).
      if (result.error?.code === "23502" && !records[0].store_num) result = await ctx.db.from("issues").insert(records.map((record) => ({ ...record, store_num: "" }))).select();
      const saved = check(result) || [];
      await recordChange(ctx.db, ctx.op, { action: "insert", table: "issues", after: saved, summary: `Logged ${saved.map((row) => rowLabel("issues", row)).join(", ")}: ${oneLine(title)}` });
      return { issues: saved };
    },
  },
  {
    name: "update_issue",
    title: "Update an issue",
    access: "write",
    description: "Changes an issue's status and/or records an action taken (added to its history, as in the website).",
    inputSchema: {
      type: "object",
      properties: {
        id: idArg,
        status: { type: "string", enum: ISSUE_STATES },
        action: str("What was done (shown as the latest action and in the history)", { maxLength: 5000 }),
        updated_at: updatedAtArg,
      },
      required: ["id"],
      additionalProperties: false,
    },
    async run(ctx, { id, status, action, updated_at: updatedAt }) {
      if (!status && !action) throw badRequest("Give a status, an action, or both");
      if (action) checkValues(action, "action");
      const current = await getRow(ctx.db, "issues", id);
      if (!current) throw notFound(`Issue ${id}`);
      const previous = normalizeIssueStatus(current.status);
      const next = status || previous;
      const ts = nowIso();
      const patch = { status: next, history: [...issueHistory(current), { ts, kind: "update", prev: previous, status: next, action: action || "", by: ctx.op.actor }] };
      if (action) patch.action_taken = action;
      const saved = await guardedPatch(ctx.db, "issues", current, patch, updatedAt);
      await recordChange(ctx.db, ctx.op, { action: "update", table: "issues", before: [current], after: [saved], summary: `${rowLabel("issues", saved)}${next !== previous ? ` → ${next}` : ""}${action ? `: ${oneLine(action)}` : ""}` });
      return { issue: saved };
    },
  },
  {
    name: "create_onboarding",
    title: "Start onboarding",
    access: "write",
    description: "Creates an onboarding record for a store on Uber Eats (ue), DoorDash (dd), Grubhub (gh) or ezCater (ez), and sets the store's platform status to match.",
    inputSchema: {
      type: "object",
      properties: {
        store_num: STORE_NUM,
        platform: { type: "string", enum: OB_PLATFORM_KEYS },
        status: { type: "string", enum: OB_STATES, description: "Default Work in Progress" },
        details: str("What the request is about", { maxLength: 5000 }),
      },
      required: ["store_num", "platform"],
      additionalProperties: false,
    },
    async run(ctx, { store_num: num, platform, status = "Work in Progress", details = "" }) {
      checkValues(details, "details");
      const store = await storeByNum(ctx.db, num);
      if (!store) throw notFound(`Store ${num}`);
      const open = check(await ctx.db.from("onboarding").select("id,status").eq("store_num", String(num)).eq("platform", platform)) || [];
      if (open.length) throw new ApiError(409, `Store ${num} already has a ${PLATFORM_NAMES[platform]} onboarding record (id ${open[0].id}). Use update_onboarding.`, { code: "EXISTS" });
      const ts = nowIso();
      const record = {
        group_id: `O${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, store_num: String(num), franchisee_id: store.franchisee_id ?? null,
        platform, status, details, last_update: "", created_at: ts, updated_at: ts, history: [{ ts, kind: "created", status, action: "", by: ctx.op.actor }],
      };
      const saved = check(await ctx.db.from("onboarding").insert([record]).select()) || [];
      await recordChange(ctx.db, ctx.op, { action: "insert", table: "onboarding", after: saved, summary: `Started ${rowLabel("onboarding", saved[0])} · ${status}` });
      await syncStorePlatform(ctx, num, platform, status);
      return { onboarding: saved[0] };
    },
  },
  {
    name: "update_onboarding",
    title: "Update onboarding",
    access: "write",
    description: "Changes an onboarding record's status and/or adds a progress note (added to its history), and sets the store's platform status to match.",
    inputSchema: {
      type: "object",
      properties: { id: idArg, status: { type: "string", enum: OB_STATES }, note: str("Progress note", { maxLength: 5000 }), updated_at: updatedAtArg },
      required: ["id"],
      additionalProperties: false,
    },
    async run(ctx, { id, status, note, updated_at: updatedAt }) {
      if (!status && !note) throw badRequest("Give a status, a note, or both");
      if (note) checkValues(note, "note");
      const current = await getRow(ctx.db, "onboarding", id);
      if (!current) throw notFound(`Onboarding record ${id}`);
      const next = status || current.status;
      const ts = nowIso();
      const patch = { status: next, history: [...sortedHistory(current), { ts, kind: "update", prev: current.status, status: next, action: note || "", by: ctx.op.actor }] };
      if (note) patch.last_update = note;
      const saved = await guardedPatch(ctx.db, "onboarding", current, patch, updatedAt);
      await recordChange(ctx.db, ctx.op, { action: "update", table: "onboarding", before: [current], after: [saved], summary: `${rowLabel("onboarding", saved)}${next !== current.status ? ` → ${next}` : ""}${note ? `: ${oneLine(note)}` : ""}` });
      if (OB_PLATFORM_KEYS.includes(saved.platform)) await syncStorePlatform(ctx, saved.store_num, saved.platform, next);
      return { onboarding: saved };
    },
  },
  {
    name: "add_walmart",
    title: "Add stores to Walmart",
    access: "write",
    description: "Adds stores to the Walmart tab at a stage, and sets each store's Walmart platform status to match.",
    inputSchema: {
      type: "object",
      properties: {
        store_nums: { type: "array", minItems: 1, maxItems: 50, items: STORE_NUM },
        stage: { type: "string", enum: WM_STAGES, description: `Default ${WM_STAGES[0]}` },
        note: str("Note", { maxLength: 2000 }),
      },
      required: ["store_nums"],
      additionalProperties: false,
    },
    async run(ctx, { store_nums: storeNums, stage = WM_STAGES[0], note = "" }) {
      checkValues(note, "note");
      const nums = [...new Set(storeNums.map(String))];
      const stores = check(await ctx.db.from("stores").select("num").in("num", nums)) || [];
      const missing = nums.filter((num) => !stores.some((store) => String(store.num) === num));
      if (missing.length) throw notFound(`Store ${missing.join(", ")}`);
      const existing = check(await ctx.db.from("walmart").select("store_num").in("store_num", nums)) || [];
      if (existing.length) throw new ApiError(409, `Already on the Walmart tab: ${existing.map((row) => row.store_num).join(", ")}. Use update_walmart.`, { code: "EXISTS" });
      const ts = nowIso();
      const saved = check(await ctx.db.from("walmart").insert(nums.map((num) => ({
        store_num: num, stage, notes: note, created_at: ts, updated_at: ts, history: [{ ts, kind: "created", stage, ...(note ? { note } : {}), by: ctx.op.actor }],
      }))).select()) || [];
      await recordChange(ctx.db, ctx.op, { action: "insert", table: "walmart", after: saved, summary: `Added store ${nums.join(", ")} to Walmart · ${stage}` });
      for (const num of nums) await syncStorePlatform(ctx, num, "wm", WM_STAGE_PLATFORM[stage]);
      return { walmart: saved };
    },
  },
  {
    name: "update_walmart",
    title: "Update Walmart",
    access: "write",
    description: "Moves a store's Walmart record to another stage and/or adds a note (added to its history), and sets the store's Walmart platform status to match.",
    inputSchema: {
      type: "object",
      properties: { id: idArg, stage: { type: "string", enum: WM_STAGES }, note: str("Note", { maxLength: 2000 }), updated_at: updatedAtArg },
      required: ["id"],
      additionalProperties: false,
    },
    async run(ctx, { id, stage, note, updated_at: updatedAt }) {
      if (!stage && !note) throw badRequest("Give a stage, a note, or both");
      if (note) checkValues(note, "note");
      const current = await getRow(ctx.db, "walmart", id);
      if (!current) throw notFound(`Walmart record ${id}`);
      const before = WM_STAGES.includes(current.stage) ? current.stage : WM_STAGES[0];
      const after = stage || before;
      const ts = nowIso();
      const entry = { ts, kind: "update", ...(after !== before ? { from: before, to: after } : {}), ...(note ? { note } : {}), by: ctx.op.actor };
      const patch = { stage: after, history: [...sortedHistory(current), entry], ...(note ? { notes: note } : {}) };
      const saved = await guardedPatch(ctx.db, "walmart", current, patch, updatedAt);
      await recordChange(ctx.db, ctx.op, { action: "update", table: "walmart", before: [current], after: [saved], summary: `${rowLabel("walmart", saved)}${after !== before ? ` → ${after}` : ""}${note ? `: ${oneLine(note)}` : ""}` });
      if (after !== before) await syncStorePlatform(ctx, saved.store_num, "wm", WM_STAGE_PLATFORM[after]);
      return { walmart: saved };
    },
  },
  {
    name: "set_store_platform",
    title: "Set a store's delivery-app status",
    access: "write",
    description: "Sets one store's status on one delivery app (Delivery Platforms in the website). Onboarding records are not changed; use update_onboarding when the store has one.",
    inputSchema: {
      type: "object",
      properties: { store_num: STORE_NUM, platform: { type: "string", enum: PLATFORM_KEYS }, status: { type: "string", enum: PLATFORM_STATES } },
      required: ["store_num", "platform", "status"],
      additionalProperties: false,
    },
    async run(ctx, { store_num: num, platform, status }) {
      const saved = await syncStorePlatform(ctx, num, platform, status);
      if (!saved) throw notFound(`Store ${num}`);
      return { store: saved };
    },
  },
  {
    name: "add_store_note",
    title: "Add a store note",
    access: "write",
    description: "Adds a timestamped note to a store.",
    inputSchema: {
      type: "object",
      properties: { store_num: STORE_NUM, text: str("The note", { minLength: 1, maxLength: 5000 }) },
      required: ["store_num", "text"],
      additionalProperties: false,
    },
    async run(ctx, { store_num: num, text }) {
      checkValues(text, "text");
      const saved = await mergeStore(ctx, num, (store) => ({ notes: [...listOf(store.notes), { ts: nowIso(), text, by: ctx.op.actor }] }),
        (row) => `Note on store ${row.num}: ${oneLine(text)}`);
      if (!saved) throw notFound(`Store ${num}`);
      return { store: saved };
    },
  },
];

export const toolByName = (name) => TOOLS.find((tool) => tool.name === name) || null;

/** Inserts rows that take the next free numeric id (franchisees, staff), retrying when a teammate took it first. */
async function insertWithNextIds(db, table, records) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const max = check(await db.from(table).select("id").order("id", { ascending: false }).limit(1));
    let next = (Number(max?.[0]?.id) || 0) + 1;
    const { data, error } = await db.from(table).insert(records.map((record) => ({ ...record, id: next++ }))).select();
    if (!error) return data || [];
    const isIdClash = error.code === "23505" && String(error.message || "").toLowerCase().includes("pkey");
    if (!isIdClash || attempt === 3) throw dbError(error);
  }
  return [];
}
