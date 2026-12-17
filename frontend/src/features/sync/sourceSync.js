/*
 * Sync from source files — reading the 3 synced Excel files, the keep list, and saving a plan.
 * The rules and the plan itself are in syncRules.js. Every write goes through /api/source-sync (one run id per save),
 * so the whole run shows in Settings → Manage AI access → Activity & undo and can be undone there.
 */
import { TABLES, fetchAll, fetchRow, readSetting, syncWrite, writeSetting } from "../../services/api.js";
import { contactsOf, emptyPlatforms, rolesOf, territorySet } from "../../domain/records.js";
import { compareNumbers } from "../../lib/text.js";
import { loadXlsx } from "../../lib/xlsx.js";
import { DEFAULT_KEEP, SHEETS, SOURCE_FILES, blockedKeys, combineFiles, identifyFile, nameKey, phoneKey, readSheet } from "./syncRules.js";

/** app_settings key of the keep list: { items: [{ key, label, at, by }] }. */
export const KEEP_KEY = "source_sync_keep";

const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const sheetName = (workbook, wanted) => workbook.SheetNames.find((name) => name.trim().toLowerCase() === wanted.toLowerCase()) || null;

/**
 * Reads the chosen files: all 3 must be there, each with both sheets and every needed column.
 * Returns { files: [{ source, name, modified, today, contacts, assignments }], combined } or { error }.
 */
export async function readSourceFiles(fileList) {
  const chosen = [...fileList];
  const unknown = chosen.filter((file) => !identifyFile(file.name));
  if (unknown.length) {
    return { error: `${unknown.map((file) => `"${file.name}"`).join(", ")} ${unknown.length === 1 ? "is" : "are"} not one of the 3 synced files. Choose: ${SOURCE_FILES.map((source) => source.fileName).join(", ")}.` };
  }
  const bySource = new Map();
  for (const file of chosen) {
    const source = identifyFile(file.name);
    if (bySource.has(source.id)) return { error: `Two files look like ${source.label}: "${bySource.get(source.id).name}" and "${file.name}". Choose only one of them.` };
    bySource.set(source.id, file);
  }
  const missing = SOURCE_FILES.filter((source) => !bySource.has(source.id));
  if (missing.length) {
    return { error: `Missing ${missing.map((source) => `"${source.fileName}"`).join(" and ")}. Choose all 3 files together (hold Ctrl and click each one).` };
  }

  const XLSX = await loadXlsx();
  const files = [];
  for (const source of SOURCE_FILES) {
    const file = bySource.get(source.id);
    let workbook;
    try {
      workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
    } catch {
      return { error: `Couldn't open "${file.name}". Make sure it is the .xlsx file and not open in a broken state, then try again.` };
    }
    const modified = new Date(file.lastModified);
    const entry = { source, name: file.name, modified, today: sameDay(modified, new Date()) };
    for (const [slot, sheet] of [["contacts", SHEETS.contacts], ["assignments", SHEETS.assignments]]) {
      const name = sheetName(workbook, sheet.name);
      if (!name) return { error: `"${file.name}" has no "${sheet.name}" sheet. The sync needs the "All Contacts" and "Store Assignments" sheets.` };
      const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: "", raw: true, blankrows: false });
      const result = readSheet(grid, sheet);
      if (result.missing) {
        return { error: `"${file.name}" · "${sheet.name}" is missing the column${result.missing.length === 1 ? "" : "s"} ${result.missing.map((column) => `"${column}"`).join(", ")}.` };
      }
      entry[slot] = result.rows;
    }
    files.push(entry);
  }
  return { files, combined: combineFiles(files) };
}

/* ------------------------------------------------------------------ the keep list */

const defaultKeep = () => DEFAULT_KEEP.map((item) => ({ ...item, at: null, by: "" }));

/** Returns { items } | { error }. Never saved yet = the starting list. */
export async function loadKeepList() {
  const result = await readSetting(KEEP_KEY);
  if (result.error) return { error: result.error };
  return { items: Array.isArray(result.value?.items) ? result.value.items : defaultKeep() };
}

/** Adds (add = [{ key, label }]) and / or removes keys, on top of the latest saved list. Returns { items } | { error }. */
export async function changeKeepList({ add = [], remove = [] }, by) {
  const latest = await loadKeepList();
  if (latest.error) return latest;
  const at = new Date().toISOString();
  const items = latest.items.filter((item) => !remove.includes(item.key));
  add.forEach((item) => { if (!items.some((saved) => saved.key === item.key)) items.push({ key: item.key, label: item.label, at, by }); });
  const error = await writeSetting(KEEP_KEY, { items });
  return error ? { error } : { items };
}

/** A keep-list label for a preview row. */
export function keepLabel(item) {
  if (item.kind === "contact") return `${item.after} — never add (${item.title})`;
  if (item.key.startsWith("delete:")) return `${item.title} — never delete`;
  if (item.key.startsWith("add:")) return `${item.title} — never add`;
  return `${item.title} · ${item.field} — never change`;
}

/* ------------------------------------------------------------------ saving */

const chunks = (list, size) => {
  const out = [];
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
  return out;
};

async function eachLimited(items, limit, task) {
  for (const part of chunks(items, limit)) await Promise.all(part.map(task));
}

const roleText = (roles) => (roles.has("FBC") && roles.has("OM") ? "OM & FBC" : roles.has("OM") ? "OM" : roles.has("FBC") ? "FBC" : "");
const failText = (result) => (result.gone ? "it was deleted by a teammate" : result.conflict ? "a teammate kept changing it — try again"
  : result.error?.message || "it couldn't be saved");

/**
 * Loads the latest row, asks mutate(fresh) for { patch, problems } and saves it through the sync route.
 * Starts again when a teammate saved in between (mutate then sees their save). Returns the write result plus problems.
 */
async function rowSave(runId, table, id, mutate, summary) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let fresh;
    try {
      fresh = await fetchRow(table, id);
    } catch (error) {
      return { error, problems: [] };
    }
    if (!fresh) return { gone: true, problems: [] };
    const { patch, problems = [] } = mutate(fresh);
    if (!patch || !Object.keys(patch).length) return { unchanged: true, problems };
    const result = await syncWrite({ runId, action: "update", table, id, updatedAt: fresh.updated_at ?? undefined, patch, summary });
    if (result.conflict) continue;
    return { ...result, problems };
  }
  return { conflict: true, problems: [] };
}

/**
 * Saves the ticked items of a plan, then deletes the ticked deletes.
 * selected: Set of add / change keys to save. deletes: Set of delete keys. onProgress(done, total).
 * Order: new franchisees and FBC / OM → role changes → franchisee contacts and territories → store changes →
 * new stores → deletes (stores, then FBC / OM after taking them off their stores, then franchisees with no store left).
 * Returns { runId, applied: Set of keys, failures: [{ key, text }] }.
 */
export async function runSync(plan, { selected, deletes }, onProgress = () => {}) {
  const runId = crypto.randomUUID();
  const blocked = blockedKeys(plan, selected);
  const picked = (list) => list.filter((item) => selected.has(item.key) && !blocked.has(item.key));
  const adds = picked(plan.adds);
  const changes = picked(plan.changes);
  const del = {
    stores: plan.deletes.stores.filter((item) => deletes.has(item.key)),
    staff: plan.deletes.staff.filter((item) => deletes.has(item.key)),
    franchisees: plan.deletes.franchisees.filter((item) => deletes.has(item.key)),
  };
  const applied = new Set();
  const failures = [];
  const fail = (item, text) => failures.push({ key: item.key, text: `${item.title}${item.field ? ` · ${item.field}` : ""}: ${text}` });
  const total = adds.length + changes.length + del.stores.length + del.staff.length + del.franchisees.length || 1;
  let done = 0;
  const step = (amount = 1) => { done += amount; onProgress(Math.min(done, total), total); };
  onProgress(0, total);

  /** "new:<key>" of a new franchisee / FBC / OM -> its id once added. */
  const newIds = new Map();
  const idOf = (target) => (typeof target === "string" && target.startsWith("new:") ? newIds.get(target) ?? null : target);

  // 1. New franchisees and new FBC / OM.
  for (const [kind, table, refOf] of [
    ["franchisee", TABLES.franchisees, (row) => `new:${nameKey(row.name)}`],
    ["staff", TABLES.staff, (row) => `new:${String(row.email || "").toLowerCase()}`],
  ]) {
    for (const part of chunks(adds.filter((item) => item.kind === kind), 100)) {
      const rows = part.map((item) => (kind === "franchisee" ? { ...item.record, closed: false, notes: "" } : item.record));
      const result = await syncWrite({ runId, action: "insert", table, rows,
        summary: `Sync: added ${part.length === 1 ? part[0].title : `${part.length} ${kind === "franchisee" ? "franchisees" : "FBC / OM"}`}` });
      if (result.error) part.forEach((item) => fail(item, result.error.message || "not added"));
      else {
        (result.rows || []).forEach((row) => newIds.set(refOf(row), row.id));
        part.forEach((item) => (newIds.has(refOf(item.record)) ? applied.add(item.key) : fail(item, "not added")));
      }
      step(part.length);
    }
  }

  // 2. FBC / OM who now also have the other role.
  await eachLimited(changes.filter((item) => item.kind === "staff"), 4, async (item) => {
    const result = await rowSave(runId, TABLES.staff, item.staffId, (fresh) => {
      const roles = new Set(rolesOf(fresh).filter((role) => role === "FBC" || role === "OM"));
      item.roles.forEach((role) => roles.add(role));
      const role = roleText(roles);
      return { patch: role && role !== fresh.role ? { role } : null };
    }, `Sync: ${item.title} is now ${item.after}`);
    if (result.error || result.gone || result.conflict) fail(item, failText(result)); else applied.add(item.key);
    step();
  });

  // 3. Franchisees: new emails / phones (added, never removed) and territories.
  const byFranchisee = new Map();
  [...adds.filter((item) => item.kind === "contact"), ...changes.filter((item) => item.kind === "franchisee")].forEach((item) => {
    if (!byFranchisee.has(item.franchiseeId)) byFranchisee.set(item.franchiseeId, []);
    byFranchisee.get(item.franchiseeId).push(item);
  });
  await eachLimited([...byFranchisee.entries()], 4, async ([id, items]) => {
    const result = await rowSave(runId, TABLES.franchisees, id, (fresh) => {
      const contacts = contactsOf(fresh).slice();
      items.filter((item) => item.kind === "contact").forEach(({ contact }) => {
        const exists = contacts.some((saved) => (contact.type === "email"
          ? saved.type === "email" && String(saved.value || "").trim().toLowerCase() === contact.value
          : phoneKey(saved.value) === phoneKey(contact.value)));
        if (!exists) contacts.push(contact);
      });
      const territories = territorySet(fresh.territory);
      items.filter((item) => item.kind === "franchisee").forEach((item) => item.territories.forEach((territory) => territories.add(territory)));
      const territory = [...territories].sort(compareNumbers).join(", ");
      const patch = {};
      if (contacts.length !== contactsOf(fresh).length) patch.contacts = contacts;
      if (territory !== String(fresh.territory || "")) patch.territory = territory;
      return { patch };
    }, `Sync: ${items[0].title} — ${items.map((item) => (item.kind === "contact" ? `added ${item.after}` : `territory ${item.after}`)).join(", ")}`);
    items.forEach((item) => (result.error || result.gone || result.conflict ? fail(item, failText(result)) : applied.add(item.key)));
    step(items.length);
  });

  // 4. Store changes, one save per store. A field a teammate changed since the preview is left alone.
  const byStore = new Map();
  changes.filter((item) => item.kind === "store").forEach((item) => {
    if (!byStore.has(item.storeId)) byStore.set(item.storeId, []);
    byStore.get(item.storeId).push(item);
  });
  await eachLimited([...byStore.entries()], 4, async ([id, items]) => {
    const used = [];
    const result = await rowSave(runId, TABLES.stores, id, (fresh) => {
      const patch = {};
      const problems = [];
      used.length = 0;
      items.forEach((item) => {
        if (String(fresh[item.column] ?? "") !== String(item.beforeRaw ?? "")) { problems.push([item, "a teammate changed it after the preview, so it was left as they saved it"]); return; }
        const value = idOf(item.value);
        if (value == null) { problems.push([item, "the new record it needs wasn't added"]); return; }
        patch[item.column] = value;
        used.push(item);
      });
      return { patch, problems };
    }, `Sync: store ${items[0].num} — ${items.map((item) => `${item.field} ${item.after || "—"}`).join(", ")}`);
    result.problems.forEach(([item, text]) => fail(item, text));
    if (result.error || result.gone || result.conflict) used.forEach((item) => fail(item, failText(result)));
    else used.forEach((item) => applied.add(item.key));
    step(items.length);
  });

  // 5. New stores.
  const newStores = adds.filter((item) => item.kind === "store");
  const ready = [];
  newStores.forEach((item) => {
    const owner = idOf(item.owner);
    if (owner == null) { fail(item, "its new owner wasn't added"); step(); return; }
    ready.push({ item, row: {
      num: item.num, franchisee_id: owner, territory: item.record.territory || "", address: item.record.address || "", city: item.record.city || "",
      state: item.record.state || "", zip: item.record.zip || "", phone: item.record.phone || "", fbc_id: idOf(item.fbc), om_id: idOf(item.om),
      closed: false, platforms: emptyPlatforms(), gbp: "", notes: [],
    } });
  });
  for (const part of chunks(ready, 100)) {
    const result = await syncWrite({ runId, action: "insert", table: TABLES.stores, rows: part.map((entry) => entry.row),
      summary: `Sync: added ${part.length === 1 ? `store ${part[0].item.num}` : `${part.length} stores`}` });
    part.forEach(({ item }) => (result.error ? fail(item, result.error.message || "not added") : applied.add(item.key)));
    step(part.length);
  }

  // 6. Deletes, only the ticked ones. A deleted store's issues, onboarding and call logs stay as history.
  for (const item of del.stores) {
    const result = await syncWrite({ runId, action: "delete", table: TABLES.stores, id: item.id, summary: `Sync: deleted store ${item.num}` });
    if (result.error || result.conflict) fail(item, failText(result)); else applied.add(item.key);
    step();
  }
  if (del.staff.length || del.franchisees.length) {
    let stores;
    try { stores = await fetchAll(TABLES.stores); } catch (error) {
      [...del.staff, ...del.franchisees].forEach((item) => fail(item, error.message || "couldn't check their stores"));
      return { runId, applied, failures };
    }
    for (const item of del.staff) {
      let ok = true;
      for (const store of stores.filter((row) => String(row.fbc_id) === String(item.id) || String(row.om_id) === String(item.id))) {
        const result = await rowSave(runId, TABLES.stores, store.id, (fresh) => {
          const patch = {};
          if (String(fresh.fbc_id) === String(item.id)) patch.fbc_id = null;
          if (String(fresh.om_id) === String(item.id)) patch.om_id = null;
          return { patch };
        }, `Sync: store ${store.num} — ${item.title} taken off before deleting them`);
        if (result.error || result.conflict) { ok = false; fail(item, `couldn't take them off store ${store.num}: ${failText(result)}`); break; }
      }
      if (ok) {
        const result = await syncWrite({ runId, action: "delete", table: TABLES.staff, id: item.id, summary: `Sync: deleted ${item.title}` });
        if (result.error || result.conflict) fail(item, failText(result)); else applied.add(item.key);
      }
      step();
    }
    for (const item of del.franchisees) {
      const result = await syncWrite({ runId, action: "delete", table: TABLES.franchisees, id: item.id, summary: `Sync: deleted franchisee ${item.title}` });
      if (result.error?.code === "STILL_USED") fail(item, `kept: ${result.error.message}`);
      else if (result.error || result.conflict) fail(item, failText(result));
      else applied.add(item.key);
      step();
    }
  }
  return { runId, applied, failures };
}
