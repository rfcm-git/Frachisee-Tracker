import { useEffect } from "react";
import { fetchChanges, fetchRow } from "../services/api.js";
import { loadAll } from "../state/appActions.js";
import { useAuthStore } from "../state/authStore.js";
import { updateData, useDataStore } from "../state/dataStore.js";
import { notify } from "../state/notificationStore.js";

const POLL_MS = 5000;
/** When AI access isn't set up on the server (or the check keeps failing), wait this long before asking again. */
const BACKOFF_MS = 10 * 60_000;
/** More changed rows than this in one check reload everything instead of row by row. */
const MAX_ROW_FETCHES = 30;

/** Database table → key in the data store. */
const STORE_KEY = {
  franchisees: "franchisees", stores: "stores", staff: "staff", issues: "issues", onboarding: "onboarding",
  call_logs: "callLogs", walmart: "walmart", coverage_snapshots: "snapshots",
};

const sameId = (a, b) => String(a) === String(b);

function putRow(key, row) {
  updateData((data) => {
    const list = data[key] || [];
    return { [key]: list.some((item) => sameId(item.id, row.id)) ? list.map((item) => (sameId(item.id, row.id) ? row : item)) : [...list, row] };
  });
}

const dropRow = (key, id) => updateData((data) => ({ [key]: (data[key] || []).filter((item) => !sameId(item.id, id)) }));

/** Brings the changed rows into the screen: deleted ones go, the rest are read again. */
async function applyChanges(changes) {
  const last = new Map();   // "table|id" → last action
  changes.forEach((change) => change.rowIds.forEach((id) => last.set(`${change.table}|${id}`, { table: change.table, id, action: change.action })));
  const targets = [...last.values()].filter((item) => STORE_KEY[item.table]);
  if (targets.length > MAX_ROW_FETCHES) { await loadAll({ silent: true }); return; }
  for (const { table, id, action } of targets) {
    const key = STORE_KEY[table];
    if (action === "delete") { dropRow(key, id); continue; }
    const row = await fetchRow(table, id);
    if (row) putRow(key, row);
    else dropRow(key, id);
  }
}

/** One bell notification per AI request (a request may change several records). */
function announce(changes) {
  const byOp = new Map();
  changes.forEach((change) => { if (!byOp.has(change.opId)) byOp.set(change.opId, []); byOp.get(change.opId).push(change); });
  byOp.forEach((list) => {
    const [first] = list;
    const isUndo = first.actor.startsWith("Undo");
    const isSync = first.actor.startsWith("Sync · ");
    const rest = list.slice(1).map((change) => change.summary);
    notify({
      title: isUndo ? "Change undone" : isSync ? `${first.actor.slice(7)} synced the source files` : `${first.actor.replace(/^AI · /, "")} updated the tracker`,
      subtitle: isSync && list.length > 1 ? `${list.length} changes` : first.summary,
      body: isSync ? [first.summary, ...rest].slice(0, 5).join(" · ") + (list.length > 5 ? ` · …and ${list.length - 5} more` : "") : rest.join(" · "),
      icon: isUndo ? "undo-2" : isSync ? "refresh-cw" : "bot",
      tone: first.action === "delete" ? "warn" : "ok",
    });
  });
}

/**
 * Watches for changes made through the AI connection and shows them at once:
 * the changed records are refreshed on screen and a notification lands in the bell.
 */
export function useLiveChanges() {
  useEffect(() => {
    let latest = null;
    let pausedUntil = 0;
    let busy = false;

    async function check() {
      if (busy || document.hidden || Date.now() < pausedUntil) return;
      if (useAuthStore.getState().status !== "signedIn" || useDataStore.getState().phase !== "ready") return;
      busy = true;
      try {
        const result = await fetchChanges(latest);
        if (latest !== null && result.changes?.length) {
          await applyChanges(result.changes);
          announce(result.changes);
        }
        latest = result.latest ?? latest ?? 0;
      } catch (error) {
        // Not set up yet (503) or the server is unreachable: ask again later. A 401 already shows the sign-in.
        if (error?.status !== 401) pausedUntil = Date.now() + (error?.status === 503 ? BACKOFF_MS : POLL_MS * 6);
      } finally {
        busy = false;
      }
    }

    const timer = window.setInterval(check, POLL_MS);
    const onVisible = () => { if (!document.hidden) check(); };
    document.addEventListener("visibilitychange", onVisible);
    // A new sign-in (maybe another person) starts again from the newest change.
    const stopAuth = useAuthStore.subscribe((state, previous) => { if (state.user?.id !== previous.user?.id) latest = null; });
    check();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      stopAuth();
    };
  }, []);
}
