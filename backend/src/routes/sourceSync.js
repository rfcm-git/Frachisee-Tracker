/*
 * /api/source-sync — saving for "Sync from source files" (admins, website session).
 * Every write is logged in the change log (api_changes) under one run id, so:
 *   - Settings → Manage AI access → Activity & undo can undo a whole sync run, and
 *   - everyone's open website refreshes the changed records within seconds.
 * The website works out what to change (frontend/src/features/sync); this route only writes, team-safely:
 * an update applies only while the row still has the updated_at the website read.
 *
 * POST /write { runId, action: "update", table, id, updatedAt, patch, summary }   -> { row } | 409 conflict | { gone: true }
 * POST /write { runId, action: "insert", table, rows, summary }                    -> { rows }
 * POST /write { runId, action: "delete", table, id, updatedAt?, summary }          -> { ok: true } | { gone: true } | 409
 */
import { Router } from "express";
import { ApiError, badRequest, dbError } from "../errors.js";
import { insertWithNextIds } from "../db.js";
import { recordChange } from "../ai/changes.js";
import { rowLabel } from "../ai/schema.js";

/** Columns the sync may write, per table and action. Anything else is refused. */
const COLUMNS = {
  stores: {
    update: ["territory", "address", "city", "state", "zip", "phone", "fbc_id", "om_id", "franchisee_id"],
    insert: ["num", "franchisee_id", "territory", "address", "city", "state", "zip", "phone", "fbc_id", "om_id", "closed", "platforms", "gbp", "notes"],
  },
  franchisees: {
    update: ["contacts", "territory"],
    insert: ["name", "territory", "contacts", "closed", "notes"],
  },
  staff: {
    update: ["role"],
    insert: ["name", "role", "email", "contacts"],
  },
};
/** Tables whose new rows take the next free numeric id (like the website's own forms). */
const NEXT_IDS = new Set(["franchisees", "staff"]);
const MAX_INSERT = 200;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const check = ({ data, error }) => {
  if (error) throw dbError(error);
  return data;
};
const sameTime = (a, b) => (!a && !b) || (a && b && new Date(a).getTime() === new Date(b).getTime());
const conflict = (row, table) => new ApiError(409, `${rowLabel(table, row)} was changed by someone else since the preview`, { code: "CONFLICT" });

function checkColumns(table, action, row, what) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw badRequest(`${what} must be an object`);
  const allowed = COLUMNS[table][action];
  const bad = Object.keys(row).filter((column) => !allowed.includes(column));
  if (bad.length) throw badRequest(`${what}: the sync can't write ${table}.${bad.join(", ")}`);
}

const idOf = (value) => {
  if (!(typeof value === "number" || typeof value === "string") || !/^[A-Za-z0-9_-]{1,64}$/.test(String(value))) throw badRequest("id is not valid");
  return value;
};

/** Mounted behind requireUser + requireAdmin (and the cross-site write guard). */
export function sourceSyncRouter(db) {
  const router = Router();

  router.post("/write", async (req, res) => {
    const { runId, action, table } = req.body || {};
    if (typeof runId !== "string" || !RUN_ID.test(runId)) throw badRequest("runId must be a UUID");
    if (!Object.hasOwn(COLUMNS, table)) throw badRequest("table must be stores, franchisees or staff");
    if (!["update", "insert", "delete"].includes(action)) throw badRequest("action must be update, insert or delete");
    const who = req.user.display_name || req.user.username;
    const op = { opId: runId, keyId: null, actor: `Sync · ${who}` };
    const summary = (fallback) => String(req.body.summary || fallback).replace(/\s+/g, " ").slice(0, 400);
    const current = async (id) => check(await db.from(table).select("*").eq("id", id).maybeSingle()) || null;

    if (action === "update") {
      const id = idOf(req.body.id);
      checkColumns(table, "update", req.body.patch, "patch");
      if (!Object.keys(req.body.patch).length) throw badRequest("patch is empty");
      const before = await current(id);
      if (!before) return res.json({ gone: true });
      if (req.body.updatedAt !== undefined && !sameTime(req.body.updatedAt, before.updated_at)) throw conflict(before, table);
      const stamped = "updated_at" in before ? { ...req.body.patch, updated_at: new Date().toISOString() } : req.body.patch;
      let query = db.from(table).update(stamped).eq("id", id);
      if (before.updated_at) query = query.eq("updated_at", before.updated_at);
      const saved = check(await query.select()) || [];
      if (!saved.length) throw conflict(before, table);
      await recordChange(db, op, { action: "update", table, before: [before], after: saved, summary: summary(`Sync: edited ${rowLabel(table, saved[0])}`) });
      return res.json({ row: saved[0] });
    }

    if (action === "insert") {
      const rows = req.body.rows;
      if (!Array.isArray(rows) || !rows.length || rows.length > MAX_INSERT) throw badRequest(`rows must be a list of 1 to ${MAX_INSERT} rows`);
      rows.forEach((row, index) => checkColumns(table, "insert", row, `rows[${index}]`));
      const saved = NEXT_IDS.has(table) ? await insertWithNextIds(db, table, rows) : check(await db.from(table).insert(rows).select()) || [];
      await recordChange(db, op, { action: "insert", table, after: saved, summary: summary(`Sync: added ${saved.map((row) => rowLabel(table, row)).join(", ")}`) });
      return res.status(201).json({ rows: saved });
    }

    // delete
    const id = idOf(req.body.id);
    const before = await current(id);
    if (!before) return res.json({ gone: true });
    if (req.body.updatedAt !== undefined && !sameTime(req.body.updatedAt, before.updated_at)) throw conflict(before, table);
    // Never leave stores pointing at a deleted owner or FBC / OM: those must be moved first (each move is logged).
    if (table === "franchisees") {
      const owned = check(await db.from("stores").select("num").eq("franchisee_id", id).limit(5)) || [];
      if (owned.length) throw new ApiError(409, `${rowLabel(table, before)} still owns store ${owned.map((row) => row.num).join(", ")}`, { code: "STILL_USED" });
    }
    if (table === "staff") {
      for (const column of ["fbc_id", "om_id"]) {
        const covered = check(await db.from("stores").select("num").eq(column, id).limit(5)) || [];
        if (covered.length) throw new ApiError(409, `${rowLabel(table, before)} is still the ${column === "fbc_id" ? "FBC" : "OM"} of store ${covered.map((row) => row.num).join(", ")}`, { code: "STILL_USED" });
      }
    }
    let query = db.from(table).delete().eq("id", id);
    if (before.updated_at) query = query.eq("updated_at", before.updated_at);
    const gone = check(await query.select()) || [];
    if (!gone.length) throw conflict(before, table);
    await recordChange(db, op, { action: "delete", table, before: gone, summary: summary(`Sync: deleted ${rowLabel(table, gone[0])}`) });
    return res.json({ ok: true });
  });

  return router;
}
