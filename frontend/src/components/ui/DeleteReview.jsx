import { useEffect, useRef } from "react";
import Icon from "./Icon.jsx";

/** Select-all box: checked, unchecked or partly checked. */
function SelectAll({ checked, partly, disabled, onChange, label }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = partly; }, [partly]);
  return <label className="dr-all"><input ref={ref} type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />{label}</label>;
}

/**
 * Records that are no longer in the imported files and could be deleted. Nothing is ticked by default:
 * only the records the user ticks (picked) are deleted, after a confirmation.
 * items: [{ key, title, sub, warn }] · picked (Set of keys to delete) / setPicked.
 * Several lists can share one picked set: each only changes its own items.
 * onAlwaysKeep(item), when given, adds an "Always keep" button (the record is never offered for deletion again).
 */
export default function DeleteReview({ noun, nounPl, items, picked, setPicked, disabled, note, onAlwaysKeep }) {
  if (!items.length) return null;
  const count = items.filter((item) => picked.has(item.key)).length;
  const pick = (key, on) => setPicked((current) => {
    const next = new Set(current);
    if (on) next.add(key); else next.delete(key);
    return next;
  });
  const setAll = (on) => setPicked((current) => {
    const next = new Set(current);
    items.forEach((item) => (on ? next.add(item.key) : next.delete(item.key)));
    return next;
  });
  const many = (amount) => `${amount} ${amount === 1 ? noun : nounPl}`;

  return <div className={`warnbox show dr-box${count ? " on" : ""}`}><Icon name="trash-2" /><div>
    <div className="dr-opt"><span><b>{many(items.length)} not in the files</b>
      {note ? <span className="dr-note"> · {note}</span> : null}</span></div>
    <div className="dr-help">Nothing here is deleted unless you tick it. You are asked to confirm before anything is deleted.</div>
    <div className="dr-bar">
      <SelectAll checked={count === items.length} partly={count > 0 && count < items.length} disabled={disabled} onChange={setAll}
        label={count === items.length ? "All ticked" : `Tick all (${items.length})`} />
      <span className="muted" role="status">{count ? `${count} of ${items.length} will be deleted` : "None will be deleted"}</span>
    </div>
    <div className="bk-table bu-table dr-table"><table><thead><tr><th className="dr-col">Delete</th><th>{noun[0].toUpperCase() + noun.slice(1)}</th><th>Also affected</th>
      {onAlwaysKeep ? <th className="dr-col" /> : null}</tr></thead><tbody>
      {items.map((item) => {
        const on = picked.has(item.key);
        return <tr key={item.key} className={on ? "dr-on" : ""}>
          <td className="dr-col"><input type="checkbox" checked={on} disabled={disabled} aria-label={`Delete ${item.title}`} onChange={(event) => pick(item.key, event.target.checked)} /></td>
          <td><b>{item.title}</b>{item.sub ? <div className="muted dr-sub">{item.sub}</div> : null}</td>
          <td className={item.warn ? "dr-warn" : "muted"}>{item.warn || "Nothing else"}</td>
          {onAlwaysKeep ? <td className="dr-col"><button type="button" className="btn sm ghost" disabled={disabled} onClick={() => onAlwaysKeep(item)}
            data-tip="Never offer this for deletion again (adds it to the keep list)">Always keep</button></td> : null}
        </tr>;
      })}
    </tbody></table></div>
  </div></div>;
}
