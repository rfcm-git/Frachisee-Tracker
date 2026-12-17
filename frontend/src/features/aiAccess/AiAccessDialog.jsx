import { useEffect, useState } from "react";
import Icon from "../../components/ui/Icon.jsx";
import Modal from "../../components/ui/Modal.jsx";
import { BusyButton, CopyButton, EmptyState, LoadingState } from "../../components/ui/common.jsx";
import { useDialog } from "../../components/dialogs/dialogContext.js";
import { errorTitle } from "../../lib/errors.js";
import { formatTimestamp } from "../../lib/format.js";
import { apiAddress, createApiKey, deleteApiKey, fetchAiActivity, fetchApiKeys, undoAiChange, updateApiKey } from "../../services/api.js";
import { confirmAction } from "../../state/dialogs.js";
import { toast } from "../../state/toastStore.js";

const ACCESS_OPTIONS = [
  ["read", "Read only", "Can look at everything, can't change anything."],
  ["write", "Read, add and edit", "Can add records, edit details and update statuses. Can't delete."],
  ["full", "Full (also delete)", "Everything, including deleting records. Every change can be undone here."],
];
const ACCESS_TAG = { read: "Read only", write: "Add & edit", full: "Full" };
const EXPIRY_OPTIONS = [["30", "30 days"], ["90", "90 days"], ["365", "1 year"], ["0", "Never"]];

const box = { border: "1px solid var(--line)", borderRadius: 10, padding: 12, background: "var(--surface)" };
const code = { display: "block", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12, background: "var(--idle-soft)", borderRadius: 8, padding: "8px 10px", margin: "6px 0 0" };
const sectionTitle = { fontSize: 13, fontWeight: 700, margin: "14px 0 6px" };

function Step({ title, value, children }) {
  return <div style={{ marginTop: 10 }}>
    <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 600 }}>{title}<CopyButton value={value} title={`Copy: ${title}`} /></div>
    {children && <div className="help" style={{ marginTop: 2 }}>{children}</div>}
    <code style={code}>{value}</code>
  </div>;
}

/** mcp-remote reads the header from an environment variable (keeps the space in "Bearer …" safe on Windows). */
const ENV_AUTH = "Authorization:$" + "{AUTH}";

/** Connection steps for Claude and for a local AI, filled in with this site's address and the new key. */
function ConnectSteps({ apiKey }) {
  const mcpUrl = `${apiAddress()}/mcp`;
  const restUrl = `${apiAddress()}/ai/v1`;
  const claudeCode = `claude mcp add --transport http franchisee-tracker ${mcpUrl} --header "Authorization: Bearer ${apiKey}"`;
  const desktop = JSON.stringify({
    mcpServers: { "franchisee-tracker": { command: "npx", args: ["-y", "mcp-remote", mcpUrl, "--header", ENV_AUTH], env: { AUTH: `Bearer ${apiKey}` } } },
  }, null, 2);
  return <>
    <Step title="Claude Code (terminal)" value={claudeCode}>Run this once in a terminal.</Step>
    <Step title="Claude Desktop" value={desktop}>Claude Desktop → Settings → Developer → Edit Config, add this, then restart Claude Desktop (needs Node.js).</Step>
    <Step title="Local AI (Open WebUI and other OpenAPI tool apps)" value={restUrl}>Add a tool server with this address and Bearer key; it reads {restUrl}/openapi.json. MCP-capable local apps can use {mcpUrl} instead.</Step>
  </>;
}

/** The new key, shown once. */
function NewKey({ apiKey, record, onDone }) {
  return <div style={{ ...box, borderColor: "var(--warn)" }}>
    <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700 }}><Icon name="triangle-alert" style={{ color: "var(--warn)" }} />Copy this key now. It won't be shown again.</div>
    <div className="help" style={{ marginTop: 4 }}>Key for <b>{record.name}</b> ({ACCESS_TAG[record.access]}). Treat it like a password: anyone who has it can {record.access === "read" ? "read" : "change"} the tracker. Don't paste it into chats, emails or shared files.</div>
    <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8 }}>
      <code style={{ ...code, margin: 0, flex: 1, fontSize: 13 }}>{apiKey}</code><CopyButton value={apiKey} title="Copy key" />
    </div>
    <div style={sectionTitle}>Connect your AI</div>
    <ConnectSteps apiKey={apiKey} />
    <div style={{ marginTop: 12, textAlign: "right" }}><button type="button" className="btn" onClick={onDone}><Icon name="check" />I saved the key</button></div>
  </div>;
}

function NewKeyForm({ onCreated }) {
  const [name, setName] = useState("");
  const [access, setAccess] = useState("read");
  const [expiry, setExpiry] = useState("90");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const result = await createApiKey({ name, access, expiresInDays: Number(expiry) });
    setBusy(false);
    if (result.error) { setError(errorTitle(result.error)); return; }
    setName("");
    onCreated(result);
  }

  return <form onSubmit={submit} style={box}>
    <div className="fgrid" style={{ marginBottom: 10 }}>
      <div className="field"><label htmlFor="ak_name">Name</label>
        <input id="ak_name" placeholder="e.g. Claude, Local AI" maxLength={60} value={name} onChange={(event) => setName(event.target.value)} /></div>
      <div className="field"><label htmlFor="ak_exp">Expires after</label>
        <select id="ak_exp" value={expiry} onChange={(event) => setExpiry(event.target.value)}>
          {EXPIRY_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></div>
    </div>
    <div className="field"><label htmlFor="ak_access">What the AI may do</label>
      <select id="ak_access" value={access} onChange={(event) => setAccess(event.target.value)}>
        {ACCESS_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <div className="help">{ACCESS_OPTIONS.find(([value]) => value === access)[2]}</div>
    </div>
    {error && <p className="auth-error" role="alert"><Icon name="circle-alert" />{error}</p>}
    <div style={{ textAlign: "right", marginTop: 8 }}>
      <BusyButton type="submit" busy={busy} busyLabel="Creating…" disabled={!name.trim()}><Icon name="key-round" />Create key</BusyButton>
    </div>
  </form>;
}

function KeysTab() {
  const [state, setState] = useState(null);
  const [version, setVersion] = useState(0);
  const [created, setCreated] = useState(null);
  const [adding, setAdding] = useState(false);
  const reload = () => setVersion((value) => value + 1);

  useEffect(() => {
    let active = true;
    fetchApiKeys().then((result) => { if (active) setState(result); });
    return () => { active = false; };
  }, [version]);

  async function change(key, fields, message) {
    const result = await updateApiKey(key.id, fields);
    if (result.error) { toast(errorTitle(result.error), "err"); return; }
    toast(message, "ok");
    reload();
  }

  function askDelete(key) {
    confirmAction({
      title: "Delete key", okLabel: "Delete", busyLabel: "Deleting…",
      text: `Delete the key "${key.name}"? Any AI using it loses access at once. Its past changes stay in the activity list.`,
      onConfirm: async () => {
        const failure = await deleteApiKey(key.id);
        if (failure) { toast(errorTitle(failure), "err"); return false; }
        toast(`Key "${key.name}" deleted`, "ok");
        reload();
      },
    });
  }

  if (created) return <NewKey apiKey={created.key} record={created.record} onDone={() => { setCreated(null); setAdding(false); reload(); }} />;
  if (state?.error) return <EmptyState error icon="circle-alert" title={errorTitle(state.error)} actions={<button type="button" className="btn" onClick={reload}>Try again</button>} />;
  if (!state) return <LoadingState text="Loading keys…" />;

  const expired = (key) => key.expiresAt && new Date(key.expiresAt) <= new Date();
  return <>
    {state.enabled === false && <p className="auth-error" role="alert"><Icon name="circle-alert" />AI access is switched off on the server (AI_ACCESS=off). Keys don't work until it is switched back on.</p>}
    <div className="help" style={{ marginBottom: 10 }}>Each AI gets its own key. Turning a key off, or deleting it, stops that AI at once. A key also stops working if the admin who made it is turned off.</div>
    {adding ? <NewKeyForm onCreated={setCreated} />
      : <button type="button" className="btn" style={{ marginBottom: 10 }} onClick={() => setAdding(true)}><Icon name="plus" />New key</button>}
    {state.keys.length === 0 ? <p className="muted" style={{ marginTop: 10 }}>No keys yet.</p>
      : <ul className="acct-list" aria-label="API keys" style={{ marginTop: 10 }}>
        {state.keys.map((key) => {
          const off = !key.active || expired(key);
          return <li key={key.id} className={`acct-row${off ? " off" : ""}`}>
            <span className="av" aria-hidden="true"><Icon name="bot" /></span>
            <div className="who">
              <b>{key.name}<span className="acct-tag admin">{ACCESS_TAG[key.access]}</span>
                {!key.active && <span className="acct-tag off">Turned off</span>}
                {key.active && expired(key) && <span className="acct-tag off">Expired</span>}</b>
              <span>{key.prefix}… · {key.lastUsedAt ? `last used ${formatTimestamp(key.lastUsedAt)}` : "never used"} · {key.expiresAt ? `${expired(key) ? "expired" : "expires"} ${formatTimestamp(key.expiresAt)}` : "never expires"}</span>
            </div>
            <div className="acts">
              <select aria-label={`Access for ${key.name}`} value={key.access} style={{ height: 36 }}
                onChange={(event) => change(key, { access: event.target.value }, `${key.name}: ${ACCESS_TAG[event.target.value]}`)}>
                {ACCESS_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <button type="button" className="iconbtn" aria-label={key.active ? `Turn off ${key.name}` : `Turn on ${key.name}`} data-tip={key.active ? "Turn off" : "Turn on"}
                onClick={() => change(key, { active: !key.active }, key.active ? `${key.name} turned off` : `${key.name} turned on`)}><Icon name={key.active ? "circle-off" : "circle-check"} /></button>
              <button type="button" className="iconbtn del" aria-label={`Delete ${key.name}`} data-tip="Delete key" onClick={() => askDelete(key)}><Icon name="trash-2" /></button>
            </div>
          </li>;
        })}
      </ul>}
    <details style={{ marginTop: 14 }}>
      <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600 }}>How to connect (for a key you already have)</summary>
      <ConnectSteps apiKey="YOUR_KEY" />
    </details>
  </>;
}

/** One row per AI request (a request can change several records), newest first. */
function groupByRequest(changes) {
  const groups = [];
  const byOp = new Map();
  changes.forEach((change) => {
    if (!byOp.has(change.opId)) { const group = { ...change, items: [] }; byOp.set(change.opId, group); groups.push(group); }
    byOp.get(change.opId).items.push(change);
  });
  return groups;
}

function ActivityTab() {
  const [state, setState] = useState(null);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((value) => value + 1);

  useEffect(() => {
    let active = true;
    fetchAiActivity().then((result) => { if (active) setState(result); });
    return () => { active = false; };
  }, [version]);

  /** A request's changes in one line; a long sync run shows its first few and a count. */
  const summaryOf = (group) => {
    const texts = group.items.map((item) => item.summary);
    return texts.length > 6 ? `${texts.slice(0, 5).join(" · ")} · …and ${texts.length - 5} more changes` : texts.join(" · ");
  };

  function askUndo(group) {
    confirmAction({
      title: group.actor.startsWith("Sync") ? "Undo this sync run" : "Undo AI change", okLabel: "Undo", busyLabel: "Undoing…", icon: "undo-2", okClass: "btn",
      text: `Undo this change by ${group.actor.replace(/^(AI|Sync) · /, "")}? ${summaryOf(group)}`,
      onConfirm: async () => {
        const result = await undoAiChange(group.id);
        if (result.error) { toast(errorTitle(result.error), "err"); return false; }
        toast("Change undone", "ok");
        reload();
      },
    });
  }

  if (state?.error) return <EmptyState error icon="circle-alert" title={errorTitle(state.error)} actions={<button type="button" className="btn" onClick={reload}>Try again</button>} />;
  if (!state) return <LoadingState text="Loading activity…" />;
  const groups = groupByRequest(state.changes);
  if (!groups.length) return <p className="muted">No AI changes yet.</p>;
  return <>
    <div className="help" style={{ marginBottom: 10 }}>The latest 150 changes made by AIs and by Sync from source files (one row per AI request or sync run). Undo puts the records back as they were, unless someone changed them again since.</div>
    <ul className="acct-list" aria-label="AI changes">
      {groups.map((group) => {
        const isUndo = group.actor.startsWith("Undo");
        const undone = group.items.every((item) => item.undoneAt);
        return <li key={group.opId} className={`acct-row${undone ? " off" : ""}`}>
          <span className="av" aria-hidden="true"><Icon name={isUndo ? "undo-2" : group.actor.startsWith("Sync") ? "refresh-cw" : group.action === "delete" ? "trash-2" : "bot"} /></span>
          <div className="who">
            <b style={{ whiteSpace: "normal" }}>{summaryOf(group)}</b>
            <span>{group.actor} · {formatTimestamp(group.at)}{undone ? " · undone" : ""}</span>
          </div>
          {!isUndo && !undone && <div className="acts">
            <button type="button" className="iconbtn" aria-label="Undo this change" data-tip="Undo" onClick={() => askUndo(group)}><Icon name="undo-2" /></button>
          </div>}
        </li>;
      })}
    </ul>
  </>;
}

/** Admins: API keys for Claude / a local AI, and everything the AIs changed. */
export default function AiAccessDialog() {
  const { close } = useDialog();
  const [tab, setTab] = useState("keys");
  const tabButton = (value, icon, label) => <button type="button" role="tab" aria-selected={tab === value}
    className={`btn${tab === value ? "" : " ghost"}`} onClick={() => setTab(value)}><Icon name={icon} />{label}</button>;
  return <Modal icon="bot" title="AI access" subtitle="Let Claude or your local AI read and update the tracker"
    footer={<button type="button" className="btn ghost" onClick={close}>Close</button>}>
    <div role="tablist" style={{ display: "flex", gap: 8, marginBottom: 14 }}>
      {tabButton("keys", "key-round", "Keys")}
      {tabButton("activity", "history", "Activity & undo")}
    </div>
    {tab === "keys" ? <KeysTab /> : <ActivityTab />}
  </Modal>;
}
