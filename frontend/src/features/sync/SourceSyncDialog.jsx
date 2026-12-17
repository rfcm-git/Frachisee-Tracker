import { useEffect, useMemo, useRef, useState } from "react";
import Icon from "../../components/ui/Icon.jsx";
import Modal from "../../components/ui/Modal.jsx";
import DeleteReview from "../../components/ui/DeleteReview.jsx";
import { useDialog } from "../../components/dialogs/dialogContext.js";
import { errorTitle } from "../../lib/errors.js";
import { formatTimestamp } from "../../lib/format.js";
import { useCurrentUser, useIsAdmin } from "../../state/authStore.js";
import { downloadBackup, loadAll } from "../../state/appActions.js";
import { useDataContext } from "../../state/dataStore.js";
import { confirmAction, requireAdmin } from "../../state/dialogs.js";
import { toast } from "../../state/toastStore.js";
import { changeKeepList, keepLabel, loadKeepList, readSourceFiles, runSync } from "./sourceSync.js";
import { DEFAULT_KEEP, SOURCE_FILES, blockedKeys, buildPlan } from "./syncRules.js";

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

/** One group of the preview (Adds or Changes): a ticked row per item, untick to leave it out. */
function ItemTable({ title, icon, items, unticked, setUnticked, blocked, needLabel, disabled, onSkip, showBefore }) {
  if (!items.length) return null;
  const on = items.filter((item) => !unticked.has(item.key)).length;
  const setAll = (value) => setUnticked((current) => {
    const next = new Set(current);
    items.forEach((item) => (value ? next.delete(item.key) : next.add(item.key)));
    return next;
  });
  const toggle = (key, value) => setUnticked((current) => {
    const next = new Set(current);
    if (value) next.delete(key); else next.add(key);
    return next;
  });
  return <>
    <div className="bu-h sync-h"><span><Icon name={icon} />{title} <span className="muted">· {on} of {items.length} ticked</span></span>
      <span className="bu-btns">
        <button type="button" className="btn sm ghost" disabled={disabled || on === items.length} onClick={() => setAll(true)}>Tick all</button>
        <button type="button" className="btn sm ghost" disabled={disabled || on === 0} onClick={() => setAll(false)}>Untick all</button>
      </span></div>
    <div className="bk-table bu-table sync-table"><table><thead><tr><th className="dr-col">Save</th><th>Store # / name</th><th>What</th>
      <th>{showBefore ? "Old → new" : "New"}</th><th className="dr-col" /></tr></thead><tbody>
      {items.map((item) => {
        const ticked = !unticked.has(item.key);
        const isBlocked = ticked && blocked.has(item.key);
        return <tr key={item.key} className={ticked ? "" : "sync-off"}>
          <td className="dr-col"><input type="checkbox" className="sync-check" checked={ticked} disabled={disabled} aria-label={`Save ${item.title} ${item.field}`}
            onChange={(event) => toggle(item.key, event.target.checked)} /></td>
          <td className="store">{item.title}</td>
          <td>{item.field}</td>
          <td>{showBefore
            ? <div className="bu-change"><span className="bu-old">{item.before || "—"}</span><Icon name="arrow-right" /><span className="bu-new">{item.after || "—"}</span></div>
            : <span className="bu-new">{item.after || "—"}</span>}
            {isBlocked && <div className="dr-warn sync-note">Not saved: needs {item.needs.map(needLabel).join(", ")}, which is unticked</div>}</td>
          <td className="dr-col"><button type="button" className="btn sm ghost" disabled={disabled} onClick={() => onSkip(item)}
            data-tip="Never show this again (adds it to the keep list)">Always skip</button></td>
        </tr>;
      })}
    </tbody></table></div>
  </>;
}

/**
 * Sync from source files: read the 3 synced Excel files, preview every add, change and delete, save the ticked ones.
 * Admins only. Every save is one run in Settings → Manage AI access → Activity & undo, so it can be undone.
 */
export default function SourceSyncDialog() {
  const ctx = useDataContext();
  const admin = useIsAdmin();
  const user = useCurrentUser();
  const { close, setBusy } = useDialog();
  const fileRef = useRef(null);
  const [read, setRead] = useState(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [keepItems, setKeepItems] = useState(null);
  const [keepError, setKeepError] = useState("");
  const [unticked, setUnticked] = useState(() => new Set());
  const [toDelete, setToDelete] = useState(() => new Set());
  const [backupFirst, setBackupFirst] = useState(true);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const saving = !!progress;
  const who = user?.display_name || user?.username || "";

  useEffect(() => {
    let live = true;
    loadKeepList().then((loaded) => {
      if (!live) return;
      if (loaded.error) {
        setKeepError(`The keep list couldn't be loaded (${errorTitle(loaded.error)}), so only the starting list is used and "Always skip" can't be saved.`);
        setKeepItems(DEFAULT_KEEP);
      } else setKeepItems(loaded.items);
    });
    return () => { live = false; };
  }, []);

  const keep = useMemo(() => new Set((keepItems || []).map((item) => item.key)), [keepItems]);
  const plan = useMemo(() => (read && keepItems ? buildPlan(ctx, read.combined, keep) : null), [ctx, read, keepItems, keep]);
  const selected = useMemo(() => new Set(plan ? [...plan.adds, ...plan.changes].map((item) => item.key).filter((key) => !unticked.has(key)) : []), [plan, unticked]);
  const blocked = useMemo(() => (plan ? blockedKeys(plan, selected) : new Set()), [plan, selected]);
  const allDeletes = plan ? [...plan.deletes.stores, ...plan.deletes.franchisees, ...plan.deletes.staff] : [];
  const deleteItems = allDeletes.filter((item) => toDelete.has(item.key));
  const saveCount = plan ? [...plan.adds, ...plan.changes].filter((item) => selected.has(item.key) && !blocked.has(item.key)).length : 0;
  const disagreements = plan ? plan.notes.filter((note) => note.text.includes("disagree")) : [];
  const otherNotes = plan ? plan.notes.filter((note) => !note.text.includes("disagree")) : [];

  const needLabel = (key) => {
    const item = plan?.adds.find((add) => add.key === key);
    return item ? `${item.field.toLowerCase()} ${item.title}` : key;
  };

  async function chooseFiles(fileList) {
    setError("");
    setResult(null);
    setRead(null);
    setUnticked(new Set());
    setToDelete(new Set());
    setReading(true);
    try {
      const loaded = await readSourceFiles(fileList);
      if (loaded.error) setError(loaded.error);
      else { setRead(loaded); setBusy(true); }
    } catch {
      toast("The spreadsheet tool didn't load — check the internet connection", "err");
    } finally {
      setReading(false);
    }
  }

  async function skipForever(item) {
    if (keepError) { toast("The keep list can't be saved right now", "err"); return; }
    const saved = await changeKeepList({ add: [{ key: item.keepKey, label: keepLabel(item) }] }, who);
    if (saved.error) { toast(errorTitle(saved.error), "err"); return; }
    setKeepItems(saved.items);
    toast(`Added to the keep list: ${keepLabel(item)}`, "ok");
  }

  async function removeKeep(key) {
    const saved = await changeKeepList({ remove: [key] }, who);
    if (saved.error) { toast(errorTitle(saved.error), "err"); return; }
    setKeepItems(saved.items);
  }

  async function save() {
    const current = plan;
    setBusy(true);
    setProgress({ done: 0, total: 1 });
    if (backupFirst && !(await downloadBackup())) {
      setProgress(null);
      toast("The backup didn't download, so nothing was saved. Try again, or untick the backup to save without one.", "err");
      return;
    }
    let outcome;
    try {
      // The preview's plan is saved as shown: each field is only written while it still has the value shown as "old".
      outcome = await runSync(current, { selected, deletes: new Set(deleteItems.map((item) => item.key)) }, (done, total) => setProgress({ done, total }));
    } catch (failure) {
      outcome = { applied: new Set(), failures: [{ key: "", text: `Stopped: ${errorTitle(failure)}` }] };
    }
    const everything = [...current.adds, ...current.changes, ...current.deletes.stores, ...current.deletes.franchisees, ...current.deletes.staff];
    const applied = everything.filter((item) => outcome.applied.has(item.key));
    await loadAll({ silent: true });
    setProgress(null);
    setUnticked(new Set());
    setToDelete(new Set());
    setResult({ applied, failures: outcome.failures });
    toast(outcome.failures.length ? `Saved ${applied.length} · ${outcome.failures.length} not saved — see the list` : `Saved ${plural(applied.length, "change")}`,
      outcome.failures.length ? "err" : "ok");
  }

  function askSave() {
    const parts = [
      saveCount && `save ${plural(saveCount, "add / change", "adds / changes")}`,
      deleteItems.length && `delete ${plural(deleteItems.length, "record")}`,
    ].filter(Boolean).join(" and ");
    const askDeletes = () => confirmAction({
      title: `Delete ${plural(deleteItems.length, "record")}?`, okLabel: `Delete ${deleteItems.length}`, icon: "trash-2", okClass: "btn danger",
      text: `Delete ${plural(deleteItems.length, "record")}? ${deleteItems.slice(0, 8).map((item) => item.title).join(", ")}${deleteItems.length > 8 ? "…" : ""}. `
        + "An admin can undo this from Settings → Manage AI access → Activity & undo, or restore it from the backup. "
        + "A deleted store's issues, onboarding and call logs are kept.",
      onConfirm: () => { save(); },
    });
    const askChanges = () => confirmAction({
      title: "Save the sync?", okLabel: "Save", icon: "refresh-cw", okClass: "btn",
      text: `This will ${parts}.${backupFirst ? " A backup downloads first." : ""} The whole run can be undone from Settings → Manage AI access → Activity & undo.`,
      onConfirm: () => { if (deleteItems.length) setTimeout(askDeletes, 0); else save(); },
    });
    requireAdmin("sync from source files", () => (saveCount ? askChanges() : askDeletes()));
  }

  function retryFailed() {
    const failed = new Set(result.failures.map((failure) => failure.key));
    setResult(null);
    if (!plan) return;
    setUnticked(new Set([...plan.adds, ...plan.changes].map((item) => item.key).filter((key) => !failed.has(key))));
    setToDelete(new Set(allDeletes.map((item) => item.key).filter((key) => failed.has(key))));
  }

  if (!admin) {
    return <Modal icon="refresh-cw" title="Sync from source files" footer={<button type="button" className="btn" onClick={close}>Close</button>}>
      <p>Only admins can sync from the source files.</p>
    </Modal>;
  }

  const footer = <>
    <button type="button" className="btn ghost" disabled={saving} onClick={close}>{result ? "Close" : "Cancel"}</button>
    {!result && <button type="button" className={`btn${deleteItems.length ? " danger" : ""}`} disabled={!plan || saving || (!saveCount && !deleteItems.length)} onClick={askSave}>
      <Icon name={deleteItems.length ? "trash-2" : "refresh-cw"} />
      <span>{saving ? `Saving… ${progress.done}/${progress.total}`
        : `Save ${plural(saveCount, "change")}${deleteItems.length ? ` + delete ${deleteItems.length}` : ""}`}</span></button>}
  </>;

  return <Modal icon="refresh-cw" title="Sync from source files" subtitle="Bring the tracker in line with the 3 synced contact sheets" modalStyle={{ maxWidth: 1040 }}
    onEscape={saving ? false : undefined} footer={footer}>
    <div className="bk-steps bu-steps">
      <div className="bk-step"><h4><span className="n">1</span>Choose the 3 synced files</h4>
        <p>Pick all 3 at once (hold Ctrl and click each). Only the "All Contacts" and "Store Assignments" sheets are read.</p>
        <ul className="sync-files">{SOURCE_FILES.map((source) => {
          const file = read?.files.find((entry) => entry.source.id === source.id);
          return <li key={source.id}><Icon name="file-spreadsheet" /><span><b>{source.fileName}</b> <span className="muted">· {source.covers}</span>
            {file && <span className={file.today ? "sync-ok" : "sync-warn"}> · modified {formatTimestamp(file.modified.toISOString())}{file.today ? "" : " — not from today"}</span>}</span></li>;
        })}</ul>
        <div className="bu-btns">
          <button type="button" className="btn sm round" disabled={saving || reading} onClick={() => fileRef.current?.click()}><Icon name="upload" />{reading ? "Reading…" : "Choose files"}</button>
        </div>
        <input type="file" ref={fileRef} multiple accept=".xlsx" style={{ display: "none" }}
          onChange={(event) => { const files = [...event.target.files]; event.target.value = ""; if (files.length) chooseFiles(files); }} />
      </div>
      <div className="bk-step"><h4><span className="n">2</span>Check, then save</h4>
        <p>Every add and change is ticked; untick what you don't want. Nothing is deleted unless you tick it. Empty cells never clear saved values,
          and platforms, notes, issues, onboarding, call logs and Walmart are never touched.</p>
        <label className="sync-backup"><input type="checkbox" checked={backupFirst} disabled={saving} onChange={(event) => setBackupFirst(event.target.checked)} />
          Download a backup before saving (recommended)</label>
      </div>
    </div>

    {error && <div className="warnbox show bu-error"><Icon name="circle-alert" /><div>{error}</div></div>}
    {keepError && <div className="warnbox show"><Icon name="triangle-alert" /><div>{keepError}</div></div>}
    {read && read.files.some((file) => !file.today) && !result && <div className="warnbox show"><Icon name="triangle-alert" /><div>
      <b>{read.files.filter((file) => !file.today).map((file) => file.source.label).join(", ")}</b> {read.files.filter((file) => !file.today).length === 1 ? "is" : "are"} not
      from today. Let OneDrive finish syncing, or check you picked the latest copies, before saving.</div></div>}
    {saving && <div className="sync-progress" role="status"><div style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} /><span>Saving {progress.done} of {progress.total}…</span></div>}

    {result && <>
      <div className="bk-sum">
        {[["add:", "Added"], ["change:", "Changed"], ["delete:", "Deleted"]].map(([prefix, label]) => {
          const count = result.applied.filter((item) => item.key.startsWith(prefix)).length;
          return <div key={prefix} className={`s${count ? " ok" : ""}`}><b>{count}</b>{label}</div>;
        })}
        <div className={`s${result.failures.length ? " bad" : ""}`}><b>{result.failures.length}</b>Not saved</div>
      </div>
      {result.failures.length > 0 && <div className="warnbox show bu-error"><Icon name="circle-alert" /><div>
        <b>These were not saved.</b> Everything else was saved.
        <ul>{result.failures.slice(0, 40).map((failure, index) => <li key={`${failure.key}${index}`}>{failure.text}</li>)}</ul>
        {result.failures.length > 40 && <>…and {result.failures.length - 40} more.</>}
        <div className="bu-btns"><button type="button" className="btn sm round" onClick={retryFailed}><Icon name="rotate-ccw" />Retry the ones not saved</button></div>
      </div></div>}
      <div className="bu-h">What was saved ({result.applied.length})</div>
      {result.applied.length ? <div className="bk-table bu-table sync-table"><table><tbody>
        {result.applied.map((item) => <tr key={item.key}><td className="store">{item.title}</td><td>{item.field || (item.key.startsWith("delete:") ? "Deleted" : "")}</td>
          <td>{item.before !== undefined ? <>{item.before || "—"} <Icon name="arrow-right" /> </> : null}<span className="bu-new">{item.after || ""}</span></td></tr>)}
      </tbody></table></div> : <p className="muted">Nothing was saved.</p>}
      <div className="help">The whole run can be undone from Settings → Manage AI access → Activity & undo.</div>
    </>}

    {plan && !result && <>
      <div className="bk-sum">
        <div className="s"><b>{plan.fileStores}</b>Stores in the files</div>
        <div className={`s${plan.adds.length ? " ok" : ""}`}><b>{plan.adds.length}</b>Adds</div>
        <div className={`s${plan.changes.length ? " ok" : ""}`}><b>{plan.changes.length}</b>Changes</div>
        <div className={`s${allDeletes.length ? " warn" : ""}`}><b>{allDeletes.length}</b>Could be deleted</div>
        <div className="s"><b>{plan.kept}</b>Held back (keep list)</div>
      </div>
      {!plan.adds.length && !plan.changes.length && !allDeletes.length && <div className="warnbox show"><Icon name="circle-check" /><div>The tracker already matches the files. Nothing to save.</div></div>}

      {disagreements.length > 0 && <div className="warnbox show"><Icon name="triangle-alert" /><div>
        <b>The files disagree on {plural(disagreements.length, "store")}.</b> 530-543 and Houston win over Master_Master_combined.
        <ul>{disagreements.slice(0, 5).map((note) => <li key={note.text}>{note.text}</li>)}</ul>
        {disagreements.length > 5 && <details><summary>Show all {disagreements.length}</summary><ul>{disagreements.slice(5).map((note) => <li key={note.text}>{note.text}</li>)}</ul></details>}
      </div></div>}
      {otherNotes.length > 0 && <details className="sync-details"><summary>{plural(otherNotes.length, "note")} about the files (left as they are)</summary>
        <ul>{otherNotes.map((note, index) => <li key={`${note.text}${index}`}>{note.text}</li>)}</ul></details>}

      <ItemTable title="Adds" icon="user-plus" items={plan.adds} unticked={unticked} setUnticked={setUnticked} blocked={blocked} needLabel={needLabel}
        disabled={saving} onSkip={skipForever} />
      <ItemTable title="Changes" icon="arrow-right-left" items={plan.changes} unticked={unticked} setUnticked={setUnticked} blocked={blocked} needLabel={needLabel}
        disabled={saving} onSkip={skipForever} showBefore />

      {allDeletes.length > 0 && <div className="bu-h sync-h"><span><Icon name="trash-2" />Deletes <span className="muted">· {deleteItems.length} of {allDeletes.length} ticked</span></span></div>}
      <DeleteReview noun="store" nounPl="stores" disabled={saving} picked={toDelete} setPicked={setToDelete} onAlwaysKeep={(row) => skipForever(allDeletes.find((item) => item.key === row.key))}
        note="store numbers in none of the 3 files"
        items={plan.deletes.stores.map((item) => ({
          key: item.key, title: item.title, sub: item.sub,
          warn: [item.issues && plural(item.issues, "issue"), item.onboarding && plural(item.onboarding, "onboarding record"), item.calls && plural(item.calls, "call log")]
            .filter(Boolean).join(", ") + (item.issues || item.onboarding || item.calls ? " — kept as history" : ""),
        }))} />
      <DeleteReview noun="franchisee" nounPl="franchisees" disabled={saving} picked={toDelete} setPicked={setToDelete} onAlwaysKeep={(row) => skipForever(allDeletes.find((item) => item.key === row.key))}
        note="owners with no store left after this sync"
        items={plan.deletes.franchisees.map((item) => ({ key: item.key, title: item.title, sub: item.sub, warn: "" }))} />
      <DeleteReview noun="FBC / OM" nounPl="FBC / OM" disabled={saving} picked={toDelete} setPicked={setToDelete} onAlwaysKeep={(row) => skipForever(allDeletes.find((item) => item.key === row.key))}
        note="emails on no store of the files"
        items={plan.deletes.staff.map((item) => ({ key: item.key, title: item.title, sub: item.sub,
          warn: item.stillOn ? `Still set on ${plural(item.stillOn, "store")} in the tracker — taken off them first` : "" }))} />
    </>}

    {keepItems && <details className="sync-details"><summary>Keep list ({keepItems.length}) — things held back on purpose</summary>
      {keepItems.length ? <ul className="sync-keep">{keepItems.map((item) => <li key={item.key}><span>{item.label || item.key}
        {item.by ? <span className="muted"> · {item.by}{item.at ? `, ${formatTimestamp(item.at)}` : ""}</span> : null}</span>
        <button type="button" className="btn sm ghost" disabled={saving || !!keepError} onClick={() => removeKeep(item.key)}>Remove</button></li>)}</ul>
        : <p className="muted">Empty.</p>}
      <div className="help">Use "Always skip" or "Always keep" in the preview to add to this list. It is shared by every admin.</div>
    </details>}
  </Modal>;
}
