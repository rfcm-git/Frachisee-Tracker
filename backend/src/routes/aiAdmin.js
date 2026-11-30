/*
 * Website side of AI access (session cookie, not API keys):
 *   /api/ai-access/...  admins: make, change and delete keys; see what the AIs changed; undo a change
 *   /api/changes        everyone signed in: AI changes after an id, so the website can refresh them live
 */
import { Router } from "express";
import { badRequest } from "../errors.js";
import { changesAfter, latestChangeId, recentChanges, undoOperation } from "../ai/changes.js";
import { createKey, deleteKey, listKeys, updateKey } from "../ai/keys.js";

const toId = (value) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw badRequest("Invalid id");
  return id;
};

const publicChange = (row) => ({
  id: row.id, at: row.at, opId: row.op_id, actor: row.actor, action: row.action, table: row.table_name,
  rowIds: Array.isArray(row.row_ids) ? row.row_ids : [], summary: row.summary, undoneAt: row.undone_at || null,
});

/** Mounted behind requireUser + requireAdmin. */
export function aiAdminRouter(db, config) {
  const router = Router();

  router.get("/keys", async (_req, res) => {
    res.json({ keys: await listKeys(db), enabled: config.aiEnabled });
  });

  // The full key is in this answer only; it can't be shown again.
  router.post("/keys", async (req, res) => {
    const { name, access, expiresInDays } = req.body || {};
    const { key, record } = await createKey(db, req.user, { name, access, expiresInDays });
    res.status(201).json({ key, record });
  });

  router.patch("/keys/:id", async (req, res) => {
    const { name, access, active } = req.body || {};
    res.json({ record: await updateKey(db, toId(req.params.id), { name, access, active }) });
  });

  router.delete("/keys/:id", async (req, res) => {
    await deleteKey(db, toId(req.params.id));
    res.json({ ok: true });
  });

  router.get("/activity", async (_req, res) => {
    res.json({ changes: (await recentChanges(db, 150)).map(publicChange) });
  });

  router.post("/activity/:id/undo", async (req, res) => {
    const who = req.user.display_name || req.user.username;
    res.json({ undone: await undoOperation(db, toId(req.params.id), who) });
  });

  return router;
}

/** Mounted behind requireUser. ?after=<id> → later changes; no ?after → just the newest id to start from. */
export function changesRouter(db) {
  const router = Router();
  router.get("/", async (req, res) => {
    if (req.query.after === undefined) return res.json({ latest: await latestChangeId(db), changes: [] });
    const after = Number(req.query.after);
    if (!Number.isSafeInteger(after) || after < 0) throw badRequest("after must be a change id");
    const changes = (await changesAfter(db, after, 100)).map(publicChange);
    res.json({ latest: changes.length ? changes.at(-1).id : after, changes });
  });
  return router;
}
