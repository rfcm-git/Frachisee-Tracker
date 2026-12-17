/*
 * The AI change log (api_changes): every insert / update / delete made through the AI API, with the rows
 * before and after. The website polls the feed to refresh what changed; admins see the activity and can undo it.
 */
import { randomUUID } from "node:crypto";
import { ApiError, dbError } from "../errors.js";
import { rowLabel } from "./schema.js";

export const CHANGES_TABLE = "api_changes";
const FEED_COLUMNS = "id,at,op_id,actor,action,table_name,row_ids,summary,undone_at";

function check({ data, error }) {
  if (!error) return data;
  const code = String(error?.code || "");
  if (code === "PGRST205" || code === "42P01") throw new ApiError(503, "AI access is not set up yet: run backend/sql/03-ai-access.sql in Supabase.", { code: "AI_NOT_SET_UP" });
  throw dbError(error);
}

export const newOpId = () => randomUUID();

/**
 * Writes one log entry. op = { opId, keyId, actor }.
 * Throws when it can't be written: a change that can't be logged is reported as a failure, never silently kept.
 */
export async function recordChange(db, op, { action, table, before = null, after = null, summary }) {
  const rows = after || before || [];
  const entry = {
    op_id: op.opId,
    key_id: op.keyId ?? null,
    actor: op.actor,
    action,
    table_name: table,
    row_ids: rows.map((row) => row.id),
    summary: String(summary || `${action} ${rows.map((row) => rowLabel(table, row)).join(", ")}`).slice(0, 500),
    before,
    after,
  };
  const { error } = await db.from(CHANGES_TABLE).insert(entry);
  if (error) {
    console.error("AI change log write failed", error);
    // The data change itself is already saved: say so, so the AI doesn't repeat it and make a duplicate.
    throw new ApiError(500, "The change WAS saved, but it couldn't be added to the AI activity log, so it can't be undone from the website and other screens won't refresh by themselves. Do not repeat it; tell the person.", { code: "LOG_FAILED" });
  }
}

/** Newest change id (0 when none), so a page that just loaded only hears about later changes. */
export async function latestChangeId(db) {
  const rows = check(await db.from(CHANGES_TABLE).select("id").order("id", { ascending: false }).limit(1));
  return rows?.[0]?.id || 0;
}

/** Changes after an id, oldest first, without the row copies (for the website's live refresh). */
export async function changesAfter(db, afterId, limit = 100) {
  return check(await db.from(CHANGES_TABLE).select(FEED_COLUMNS).gt("id", afterId).order("id", { ascending: true }).limit(limit)) || [];
}

/** Recent changes, newest first, without the row copies (admin activity list). */
export async function recentChanges(db, limit = 100) {
  return check(await db.from(CHANGES_TABLE).select(FEED_COLUMNS).order("id", { ascending: false }).limit(limit)) || [];
}

const sameTime = (a, b) => (!a && !b) || (a && b && new Date(a).getTime() === new Date(b).getTime());
const withoutId = ({ id: _id, ...rest }) => rest;

/**
 * Reverts every change of one AI request (newest first). Refuses (409) when any of those rows were changed
 * again since, so Undo never wipes out a teammate's later work. Returns the number of changes reverted.
 */
export async function undoOperation(db, changeId, actor) {
  const target = check(await db.from(CHANGES_TABLE).select("*").eq("id", changeId).maybeSingle());
  if (!target) throw new ApiError(404, "That change is no longer in the log", { code: "CHANGE_GONE" });
  if (target.actor.startsWith("Undo")) throw new ApiError(400, "An undo can't be undone. Make the change again instead.", { code: "BAD_REQUEST" });
  const entries = (check(await db.from(CHANGES_TABLE).select("*").eq("op_id", target.op_id).order("id", { ascending: false })) || [])
    .filter((entry) => !entry.undone_at);
  if (!entries.length) throw new ApiError(409, "This change was already undone", { code: "ALREADY_UNDONE" });

  // Check every row first, so a refused undo normally changes nothing.
  async function current(table, id) {
    return check(await db.from(table).select("*").eq("id", id).maybeSingle()) || null;
  }
  // Read the rows of every table in a few batches (a sync run can touch hundreds of rows).
  const wanted = new Map();
  entries.forEach((entry) => (entry.action === "delete" ? entry.before : entry.after || []).forEach((row) => {
    if (!wanted.has(entry.table_name)) wanted.set(entry.table_name, new Set());
    wanted.get(entry.table_name).add(row.id);
  }));
  const now = new Map();
  for (const [table, ids] of wanted) {
    const list = [...ids];
    for (let start = 0; start < list.length; start += 150) {
      const rows = check(await db.from(table).select("*").in("id", list.slice(start, start + 150))) || [];
      rows.forEach((row) => now.set(`${table}|${row.id}`, row));
    }
  }
  for (const entry of entries) {
    for (const row of entry.action === "delete" ? [] : entry.after || []) {
      const found = now.get(`${entry.table_name}|${row.id}`);
      if (found && !sameTime(found.updated_at, row.updated_at)) {
        throw new ApiError(409, `Can't undo: ${rowLabel(entry.table_name, found)} was changed again after this change. Fix it by hand instead.`, { code: "CONFLICT" });
      }
    }
    if (entry.action === "delete") {
      for (const row of entry.before || []) {
        if (now.has(`${entry.table_name}|${row.id}`)) throw new ApiError(409, `Can't undo: ${rowLabel(entry.table_name, row)} exists again.`, { code: "CONFLICT" });
      }
    }
  }

  // Claim the changes first: when two admins press Undo together, only one gets them.
  const claimed = check(await db.from(CHANGES_TABLE).update({ undone_at: new Date().toISOString(), undone_by: actor })
    .eq("op_id", target.op_id).is("undone_at", null).select("id")) || [];
  const mine = entries.filter((entry) => claimed.some((row) => row.id === entry.id));
  if (!mine.length) throw new ApiError(409, "This change was already undone", { code: "ALREADY_UNDONE" });

  // Each write only applies while the row is still exactly as the AI left it (matched on updated_at),
  // so a save that slips in between the check above and here is never overwritten.
  const op = { opId: newOpId(), keyId: null, actor: `Undo by ${actor}` };
  const skipped = [];
  const stillAsLeft = (query, row) => (row.updated_at ? query.eq("updated_at", row.updated_at) : query);
  for (const entry of mine) {
    const table = entry.table_name;
    if (entry.action === "insert") {
      const gone = [];
      for (const row of entry.after || []) {
        const removed = check(await stillAsLeft(db.from(table).delete().eq("id", row.id), row).select()) || [];
        if (removed.length) gone.push(...removed);
        else if (await current(table, row.id)) skipped.push(rowLabel(table, row));
      }
      if (gone.length) await recordChange(db, op, { action: "delete", table, before: gone, summary: `Undo: removed ${gone.map((row) => rowLabel(table, row)).join(", ")}` });
    } else if (entry.action === "update") {
      const restored = [];
      for (const row of entry.before || []) {
        const left = (entry.after || []).find((item) => String(item.id) === String(row.id)) || {};
        const values = "updated_at" in row ? { ...withoutId(row), updated_at: new Date().toISOString() } : withoutId(row);
        const saved = check(await stillAsLeft(db.from(table).update(values).eq("id", row.id), left).select()) || [];
        if (saved.length) restored.push(...saved);
        else skipped.push(rowLabel(table, row));
      }
      if (restored.length) await recordChange(db, op, { action: "update", table, before: entry.after, after: restored, summary: `Undo: restored ${restored.map((row) => rowLabel(table, row)).join(", ")}` });
    } else if (entry.action === "delete") {
      const back = [];
      for (const row of entry.before || []) {
        const { data, error } = await db.from(table).insert([row]).select();
        if (error) skipped.push(rowLabel(table, row));
        else back.push(...(data || []));
      }
      if (back.length) await recordChange(db, op, { action: "insert", table, after: back, summary: `Undo: brought back ${back.map((row) => rowLabel(table, row)).join(", ")}` });
    }
  }
  if (skipped.length) {
    throw new ApiError(409, `Undo was only partly done: ${skipped.join(", ")} changed again (or couldn't be brought back) and was left as it is. Check it by hand.`, { code: "PARTIAL_UNDO" });
  }
  return mine.length;
}
