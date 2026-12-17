/*
 * Sync from source files — the rules: which file is which, reading the two sheets, cleaning values
 * (emails, phones, addresses, zip) so formatting never shows up as a change, combining the files
 * (530-543 and Houston win over Master_Master_combined) and building the plan of adds, changes and deletes.
 * No screen and no network here, so every rule can be tested on its own (frontend/test/sync.test.js).
 */
import { contactsOf, rolesOf, territorySet } from "../../domain/records.js";
import { phone10 } from "../../lib/format.js";
import { compareNumbers, isEmail } from "../../lib/text.js";

/* ------------------------------------------------------------------ the files */

/** The 3 synced files, told apart by name. A higher priority wins when a store is in more than one file. */
export const SOURCE_FILES = [
  { id: "master", label: "Master_Master_combined", fileName: "Master_Master_combined (synced).xlsx", test: /master[\s_-]*master[\s_-]*combined/i, priority: 1,
    covers: "515, 526, 529, 534, 568, 584, 620, 626, 642" },
  { id: "la", label: "530-543", fileName: "530-543 Master Contact Sheet (synced).xlsx", test: /530\s*-\s*543/i, priority: 2,
    covers: "530 Los Angeles, 543 Orange County" },
  { id: "houston", label: "540 Houston", fileName: "540-Houston Master Contact Sheet (synced).xlsx", test: /540\s*-?\s*houston/i, priority: 2,
    covers: "540 Houston" },
];

export const identifyFile = (fileName) => SOURCE_FILES.find((file) => file.test.test(String(fileName || ""))) || null;

/** The 2 sheets read from each file (by header name, never by column position). Other sheets are ignored. */
export const SHEETS = {
  contacts: {
    name: "All Contacts",
    columns: { territory: "Territory", num: "Store #", owner: "Owner / Franchisee", email: "Email", address: "Store Address", city: "City",
      state: "State", zip: "Zip", cell: "Cell Phone", other: "Other Phone", phone: "Store Phone" },
  },
  assignments: {
    name: "Store Assignments",
    columns: { num: "Store #", contract: "Contract #", owner: "Owner Name", fbcEmail: "FBC", fbcName: "Display Name", omEmail: "OM Email", omName: "OM Display Name" },
  },
};

const headerKey = (value) => String(value ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/** A cell as text: whole numbers without ".0", everything trimmed. */
export function cellText(value) {
  if (value == null) return "";
  if (typeof value === "number") return String(value);
  return String(value).replace(/\u00a0/g, " ").trim();
}

/** "#3219", 3219, "3219.0" -> "3219" */
export const cleanNum = (value) => cellText(value).replace(/^#\s*/, "").replace(/\.0+$/, "").trim();

/**
 * Reads one sheet's rows from its grid (array of rows of cells). The header row is the first of the top 10 rows
 * with a "Store #" cell. Returns { rows: [{ row, ...fields }] } or { missing: [column names] }.
 */
export function readSheet(grid, sheet) {
  const wanted = Object.entries(sheet.columns);
  const headerIndex = grid.slice(0, 10).findIndex((cells) => (cells || []).some((cell) => headerKey(cell) === "store #"));
  if (headerIndex < 0) return { missing: wanted.map(([, name]) => name) };
  const headers = grid[headerIndex].map(headerKey);
  const positions = {};
  const missing = [];
  wanted.forEach(([field, name]) => {
    const index = headers.indexOf(headerKey(name));
    if (index < 0) missing.push(name);
    else positions[field] = index;
  });
  if (missing.length) return { missing };
  const rows = [];
  grid.slice(headerIndex + 1).forEach((cells, index) => {
    const values = Object.fromEntries(Object.entries(positions).map(([field, column]) => [field, cellText(cells?.[column])]));
    values.num = cleanNum(values.num);
    if (!values.num) return;
    rows.push({ row: headerIndex + index + 2, ...values });
  });
  return { rows };
}

/* ------------------------------------------------------------------ cleaning rules */

/** Every valid email in a cell (split by comma, semicolon, space or new line), lowercase, without repeats. */
export function splitEmails(value) {
  const out = [];
  String(value ?? "").split(/[\s,;]+/).forEach((part) => {
    const email = part.replace(/^mailto:/i, "").replace(/^[<("'[]+|[>)"'\].]+$/g, "").toLowerCase();
    if (isEmail(email) && !out.includes(email)) out.push(email);
  });
  return out;
}

const PHONE_RE = /(?:\+?1[\s.-]*)?\(?(\d{3})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})(?:\s*(?:x|ext\.?)\s*\d{1,5})?(?:\s*\(([^()]*[A-Za-z][^()]*)\))?/gi;

/** Every phone number in a cell: [{ digits (10), phone "(xxx) xxx-xxxx", label }]. Labels come from "(Store)" after a number. */
export function parsePhones(value) {
  const out = [];
  for (const match of String(value ?? "").matchAll(PHONE_RE)) {
    const digits = match[1] + match[2] + match[3];
    if (!out.some((item) => item.digits === digits)) out.push({ digits, phone: phone10(digits), label: (match[4] || "").trim() });
  }
  return out;
}

/** The store phone of a Store Phone cell: the number labeled "Store", otherwise the first one. "" when none. */
export function pickStorePhone(value) {
  const phones = parsePhones(value);
  const store = phones.find((item) => /\bstore\b/i.test(item.label));
  return (store || phones[0])?.phone || "";
}

/** Last 10 digits, for comparing phones in any format. */
export const phoneKey = (value) => String(value ?? "").replace(/\D/g, "").slice(-10);

const US_STATES = new Set(("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA "
  + "RI SC SD TN TX UT VT VA WA WV WI WY PR").split(" "));

/**
 * Splits a whole address in one cell into its parts:
 *   "6023 Florin Rd Suite 500A | Sacramento, CA 95823"  and  "1051 El Camino Real, Redwood City, CA, 94063".
 * Returns { address, city, state, zip }, or null when it can't be split safely (then nothing is changed).
 */
export function splitAddress(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  let match;
  if (text.includes("|")) {
    const parts = text.split("|").map((part) => part.trim()).filter(Boolean);
    if (parts.length !== 2) return null;
    // "City, ST 12345" or "City ST" (no zip: city and state are still clear after the "|").
    match = parts[1].match(/^(.+?)(?:\s*,\s*|\s+)([A-Za-z]{2})\.?(?:\s*,?\s*(\d{5}(?:-\d{4})?))?$/);
    if (!match) return null;
    match = [null, parts[0], match[1], match[2], match[3]];
  } else {
    match = text.match(/^(.+),\s*([^,]+?)(?:\s*,\s*|\s+)([A-Za-z]{2})\.?\s*,?\s*(\d{5}(?:-\d{4})?)$/);
    if (!match) return null;
  }
  const [, address, city, state, zip] = match.map((part) => (part == null ? part : part.replace(/^[\s,]+|[\s,]+$/g, "")));
  if (!address || !city || !US_STATES.has(state.toUpperCase())) return null;
  return { address, city, state: state.toUpperCase(), zip: zip || "" };
}

/** The store's address parts from an All Contacts row: the split cell when City / State / Zip are empty. null when unsafe. */
export function addressOf(row) {
  const city = cellText(row.city);
  const state = cellText(row.state).toUpperCase();
  const zip = cellText(row.zip);
  const raw = cellText(row.address);
  if (city || state || zip) {
    const street = raw.includes("|") ? raw.split("|")[0].trim() : raw;
    return { address: street, city, state, zip: /^\d{1,4}$/.test(zip) ? zip.padStart(5, "0") : zip };
  }
  if (!raw) return { address: "", city: "", state: "", zip: "" };
  return splitAddress(raw);
}

const STREET_WORDS = {
  street: "st", road: "rd", avenue: "ave", av: "ave", boulevard: "blvd", drive: "dr", suite: "ste", highway: "hwy", parkway: "pkwy",
  lane: "ln", court: "ct", place: "pl", circle: "cir", center: "ctr", centre: "ctr", building: "bldg", expressway: "expy", freeway: "fwy",
  square: "sq", terrace: "ter", trail: "trl", plaza: "plz", north: "n", south: "s", east: "e", west: "w", mount: "mt", saint: "st", fort: "ft",
};

/** Address / city for comparing: no case, spaces or punctuation, common street words shortened (Road = Rd). */
export const textKey = (value) => String(value ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((word) => STREET_WORDS[word] || word).join("");

/** Same address or city? Ignores case, spaces and punctuation; when one starts with the other it is the same too. */
export function sameText(saved, incoming) {
  const a = textKey(saved);
  const b = textKey(incoming);
  if (!a || !b) return a === b;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

export const zip5 = (value) => String(value ?? "").replace(/\D/g, "").slice(0, 5);

/** Owner names for matching: no case or punctuation, word order ignored ("Doe, John" = "John Doe"), & = and. */
export const nameKey = (value) => String(value ?? "").toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter(Boolean).sort().join(" ");

/** Words in an FBC / OM cell that mean "leave as is". */
const NONE_WORDS = new Set(["", "none", "n/a", "na", "-", "—", "tbd", "vacant", "unassigned"]);

/** The person in an FBC / OM column: { email, name } or null (blank, "None" or no valid email = leave as is). */
export function personOf(emailCell, nameCell) {
  const text = cellText(emailCell);
  if (NONE_WORDS.has(text.toLowerCase())) return null;
  const email = splitEmails(text)[0];
  if (!email) return null;
  const name = cellText(nameCell);
  return { email, name: NONE_WORDS.has(name.toLowerCase()) ? "" : name };
}

/* ------------------------------------------------------------------ combining the files */

const sameKeyList = (a, b) => a.join("|") === b.join("|");

/** What two rows of the same store say differently (for the "files disagree" note). */
function disagreement(kind, older, newer) {
  const parts = [];
  if (kind === "assignments") {
    const fbc = [personOf(older.fbcEmail)?.email || "", personOf(newer.fbcEmail)?.email || ""];
    const om = [personOf(older.omEmail)?.email || "", personOf(newer.omEmail)?.email || ""];
    if (fbc[0] && fbc[1] && fbc[0] !== fbc[1]) parts.push(`FBC ${older.fbcName || fbc[0]} vs ${newer.fbcName || fbc[1]}`);
    if (om[0] && om[1] && om[0] !== om[1]) parts.push(`OM ${older.omName || om[0]} vs ${newer.omName || om[1]}`);
  } else {
    if (nameKey(older.owner) !== nameKey(newer.owner)) parts.push(`owner ${older.owner} vs ${newer.owner}`);
    if (!sameKeyList(splitEmails(older.email), splitEmails(newer.email))) parts.push("emails");
    if (!sameText(older.address, newer.address)) parts.push("address");
  }
  return parts;
}

/**
 * Puts the files together: one entry per store number.
 * files: [{ source (a SOURCE_FILES entry), contacts: rows, assignments: rows }].
 * A store in more than one file takes each sheet's row from the file with the higher priority (530-543 / Houston).
 * Returns { stores: Map num -> { num, contact, assignment, contactFrom, assignmentFrom }, notes: [{ num, text }] }.
 */
export function combineFiles(files) {
  const stores = new Map();
  const notes = [];
  const ordered = [...files].sort((a, b) => a.source.priority - b.source.priority);
  const entryOf = (num) => {
    if (!stores.has(num)) stores.set(num, { num, contact: null, assignment: null, contactFrom: null, assignmentFrom: null });
    return stores.get(num);
  };
  ordered.forEach(({ source, contacts, assignments }) => {
    [["contact", "contacts", contacts], ["assignment", "assignments", assignments]].forEach(([slot, kind, rows]) => {
      const seenHere = new Set();
      rows.forEach((row) => {
        if (seenHere.has(row.num)) {
          notes.push({ num: row.num, text: `Store ${row.num} is on more than one row of ${source.label} · ${SHEETS[kind].name}; the first row is used` });
          return;
        }
        seenHere.add(row.num);
        const entry = entryOf(row.num);
        const from = entry[`${slot}From`];
        if (entry[slot] && from) {
          const differs = disagreement(kind, entry[slot], row);
          if (differs.length) {
            const winner = source.priority >= from.priority ? source : from;
            notes.push({ num: row.num, text: `Store ${row.num}: the files disagree (${differs.join("; ")} — ${from.label} vs ${source.label}). Using ${winner.label}.` });
          }
          if (source.priority < from.priority) return;
        }
        entry[slot] = row;
        entry[`${slot}From`] = source;
      });
    });
  });
  return { stores, notes };
}

/* ------------------------------------------------------------------ the keep list */

/** Things held back on purpose. Each key never shows up again as a change or delete. */
export const DEFAULT_KEEP = [
  { key: "delete:store:21151", label: "Store #21151 — temporarily closed until March 2027, never delete" },
  { key: `delete:franchisee:${nameKey("Rohit and Raghu")}`, label: "Franchisee Rohit and Raghu (no stores) — never delete" },
  { key: "add:email:vanessa@wolflawfirm.com", label: "vanessa@wolflawfirm.com (Tinku Juneja's lawyer) — never add" },
];

/* ------------------------------------------------------------------ the plan */

const roleText = (roles) => (roles.has("FBC") && roles.has("OM") ? "OM & FBC" : roles.has("OM") ? "OM" : roles.has("FBC") ? "FBC" : "");

/** Every email of a row (its email column and its contacts), lowercase. */
const emailsOfRow = (row) => {
  const list = contactsOf(row).filter((contact) => contact.type === "email").map((contact) => String(contact.value || "").trim().toLowerCase());
  if (row?.email) list.push(String(row.email).trim().toLowerCase());
  return [...new Set(list.filter(Boolean))];
};

const territoryText = (set) => [...set].sort(compareNumbers).join(", ");

/**
 * Compares the combined files with the tracker. Nothing is saved here.
 * ctx: { franchisees, stores, staff, issues, onboarding, callLogs }. keep: Set of keep-list keys.
 * Returns {
 *   adds:    [{ key, keepKey, kind: "franchisee" | "staff" | "store" | "contact", title, field, after, needs, ... }],
 *   changes: [{ key, keepKey, kind: "store" | "franchisee" | "staff", title, field, before, after, needs, ... }],
 *   deletes: { stores: [...], franchisees: [...], staff: [...] },
 *   notes:   [{ num, text }], kept: number (items held back by the keep list), fileStores: number }
 * Items that depend on a new record name it in needs (keys of add items).
 */
export function buildPlan(ctx, combined, keep = new Set()) {
  const adds = [];
  const changes = [];
  const notes = [...combined.notes];
  let kept = 0;
  const held = (key) => { if (keep.has(key)) { kept += 1; return true; } return false; };

  const frById = new Map(ctx.franchisees.map((row) => [row.id, row]));
  const staffById = new Map(ctx.staff.map((row) => [row.id, row]));
  const storeByNum = new Map(ctx.stores.filter((store) => store.num != null && store.num !== "").map((store) => [String(store.num), store]));
  const frByEmail = new Map();
  const frByName = new Map();
  ctx.franchisees.forEach((row) => {
    emailsOfRow(row).forEach((email) => { if (!frByEmail.has(email)) frByEmail.set(email, []); frByEmail.get(email).push(row); });
    const key = nameKey(row.name);
    if (key) { if (!frByName.has(key)) frByName.set(key, []); frByName.get(key).push(row); }
  });
  const staffByEmail = new Map();
  ctx.staff.forEach((row) => emailsOfRow(row).forEach((email) => { if (!staffByEmail.has(email)) staffByEmail.set(email, row); }));

  const newOwners = new Map();   // nameKey -> { key, name, emails, cells, others, territories, stores }
  const ownerUpdates = new Map(); // franchisee id -> { row, emails, phones: [{ type, phone }], territories }
  const newStaff = new Map();    // email -> { email, name, roles: Set, stores }
  const roleUpdates = new Map(); // staff id -> { row, roles: Set }
  const ownerOfStore = new Map(); // num -> franchisee id | "new:<key>" after the sync
  const staffInFiles = new Set(); // staff ids named in the files

  const isNewRef = (target) => typeof target === "string" && target.startsWith("new:");
  const nameOfOwner = (target) => (isNewRef(target) ? newOwners.get(target.slice(4))?.name || "" : frById.get(target)?.name || "");
  /** Ids compared as text (a database id may come back as a number or a string). */
  const same = (a, b) => String(a ?? "") === String(b ?? "");

  /** The franchisee for an All Contacts row: by email first, then by name; otherwise a new one. */
  function ownerFor(contact, store) {
    const emails = splitEmails(contact.email);
    const byEmail = [...new Set(emails.flatMap((email) => frByEmail.get(email) || []))];
    const current = store ? frById.get(store.franchisee_id) : null;
    if (byEmail.length) {
      if (current && byEmail.includes(current)) return { row: current };
      if (byEmail.length > 1) notes.push({ num: contact.num, text: `Store ${contact.num}: the owner's emails match ${byEmail.map((row) => row.name).join(" and ")}; using ${byEmail[0].name}` });
      return { row: byEmail[0] };
    }
    const byName = frByName.get(nameKey(contact.owner)) || [];
    if (byName.length) return { row: current && byName.includes(current) ? current : byName[0] };
    return { newKey: nameKey(contact.owner) };
  }

  /** The staff target of an FBC / OM column: staff id, "new:<email>" or null (leave as is). */
  function staffFor(person, role, num) {
    if (!person) return null;
    const row = staffByEmail.get(person.email);
    if (row) {
      staffInFiles.add(row.id);
      if (!rolesOf(row).includes(role)) {
        if (!roleUpdates.has(row.id)) roleUpdates.set(row.id, { row, roles: new Set(rolesOf(row).filter((item) => item === "FBC" || item === "OM")) });
        roleUpdates.get(row.id).roles.add(role);
      }
      return row.id;
    }
    if (!newStaff.has(person.email)) newStaff.set(person.email, { email: person.email, name: person.name || person.email, roles: new Set(), stores: [] });
    const entry = newStaff.get(person.email);
    entry.roles.add(role);
    if (!entry.name || entry.name === entry.email) entry.name = person.name || entry.name;
    entry.stores.push(num);
    return `new:${person.email}`;
  }

  const nums = [...combined.stores.keys()].sort(compareNumbers);
  nums.forEach((num) => {
    const { contact, assignment } = combined.stores.get(num);
    const store = storeByNum.get(num) || null;

    // Owner, with the emails and phones that go to the owner's contacts.
    let owner = null;
    if (contact?.owner) {
      const found = ownerFor(contact, store);
      const emails = splitEmails(contact.email);
      const phones = [...parsePhones(contact.cell).map((item) => ({ type: "cell", phone: item.phone })),
        ...parsePhones(contact.other).map((item) => ({ type: "other", phone: item.phone }))];
      const territory = cellText(contact.territory) || cellText(assignment?.contract).slice(0, 3);
      if (found.row) {
        owner = found.row.id;
        if (!ownerUpdates.has(owner)) ownerUpdates.set(owner, { row: found.row, emails: [], phones: [], territories: new Set() });
        const entry = ownerUpdates.get(owner);
        emails.forEach((email) => { if (!entry.emails.includes(email)) entry.emails.push(email); });
        phones.forEach((item) => { if (!entry.phones.some((saved) => phoneKey(saved.phone) === phoneKey(item.phone))) entry.phones.push(item); });
        if (territory) entry.territories.add(territory);
      } else if (found.newKey) {
        owner = `new:${found.newKey}`;
        if (!newOwners.has(found.newKey)) newOwners.set(found.newKey, { key: found.newKey, name: contact.owner.replace(/\s+/g, " ").trim(), emails: [], phones: [], territories: new Set(), stores: [] });
        const entry = newOwners.get(found.newKey);
        emails.forEach((email) => { if (!entry.emails.includes(email)) entry.emails.push(email); });
        phones.forEach((item) => { if (!entry.phones.some((saved) => phoneKey(saved.phone) === phoneKey(item.phone))) entry.phones.push(item); });
        if (territory) entry.territories.add(territory);
        entry.stores.push(num);
      }
    }

    const fbc = assignment ? staffFor(personOf(assignment.fbcEmail, assignment.fbcName), "FBC", num) : null;
    const om = assignment ? staffFor(personOf(assignment.omEmail, assignment.omName), "OM", num) : null;
    const territory = cellText(contact?.territory) || cellText(assignment?.contract).slice(0, 3);
    const place = contact ? addressOf(contact) : null;
    if (contact && contact.address && !place) notes.push({ num, text: `Store ${num}: the address "${contact.address}" couldn't be split safely, so the address is left as it is` });
    const phone = contact ? pickStorePhone(contact.phone) : "";

    if (!store) {
      ownerOfStore.set(num, owner);
      const key = `add:store:${num}`;
      if (!owner) { notes.push({ num, text: `Store ${num} is new but has no owner in All Contacts, so it isn't added` }); return; }
      if (held(key)) return;
      // A new store needs its owner; a new FBC / OM that isn't added just leaves that role empty.
      const needs = isNewRef(owner) ? [`add:franchisee:${owner.slice(4)}`] : [];
      adds.push({
        key, keepKey: key, kind: "store", num, title: `Store ${num}`, field: "New store",
        after: [nameOfOwner(owner), place && [place.address, place.city, place.state].filter(Boolean).join(", ")].filter(Boolean).join(" · "),
        record: { num, territory, ...(place || {}), phone }, owner, fbc, om, needs,
      });
      return;
    }

    ownerOfStore.set(num, owner ?? store.franchisee_id);
    const title = `Store ${num}`;
    const change = (field, label, before, after, value, extra = {}) => {
      const key = `change:store:${num}:${field}`;
      if (held(key)) return;
      changes.push({ key, keepKey: key, kind: "store", num, storeId: store.id, title, field: label, column: field, before, after, beforeRaw: store[field] ?? null, value, needs: [], ...extra });
    };
    const text = (value) => String(value ?? "").trim();

    if (territory && text(store.territory) !== territory) change("territory", "Territory", text(store.territory), territory, territory);
    if (place) {
      if (place.address && !sameText(store.address, place.address)) change("address", "Address", text(store.address), place.address, place.address);
      if (place.city && !sameText(store.city, place.city)) change("city", "City", text(store.city), place.city, place.city);
      if (place.state && text(store.state).toUpperCase() !== place.state) change("state", "State", text(store.state), place.state, place.state);
      if (zip5(place.zip) && zip5(store.zip) !== zip5(place.zip)) change("zip", "Zip", text(store.zip), place.zip, place.zip);
    }
    if (phone && phoneKey(store.phone) !== phoneKey(phone)) change("phone", "Store phone", text(store.phone), phone, phone);
    if (owner != null && !same(owner, store.franchisee_id)) {
      const needs = isNewRef(owner) ? [`add:franchisee:${String(owner).slice(4)}`] : [];
      change("franchisee_id", "Owner", frById.get(store.franchisee_id)?.name || "(no owner)", `${nameOfOwner(owner)}${needs.length ? " (new)" : ""}`, owner, { needs });
    }
    [["fbc_id", "FBC", fbc], ["om_id", "OM", om]].forEach(([column, label, target]) => {
      if (target == null || same(target, store[column])) return;
      const isNew = isNewRef(target);
      const after = isNew ? `${newStaff.get(target.slice(4)).name} (new)` : staffById.get(target)?.name || "";
      change(column, label, store[column] == null ? "" : staffById.get(store[column])?.name || `#${store[column]}`, after, target,
        { needs: isNew ? [`add:staff:${String(target).slice(4)}`] : [] });
    });
  });

  // New franchisees, with their emails and phones (keep-list emails / phones left out).
  newOwners.forEach((owner) => {
    const key = `add:franchisee:${owner.key}`;
    const contacts = [
      ...owner.emails.filter((email) => !keep.has(`add:email:${email}`)).map((email) => ({ type: "email", value: email })),
      ...owner.phones.filter((item) => !keep.has(`add:phone:${phoneKey(item.phone)}`)).map((item) => ({ type: item.type, value: item.phone })),
    ];
    if (held(key)) return;
    adds.push({
      key, keepKey: key, kind: "franchisee", title: owner.name, field: "New franchisee",
      after: [`${owner.stores.length} store${owner.stores.length === 1 ? "" : "s"}`, ...contacts.map((contact) => contact.value)].join(" · "),
      record: { name: owner.name, territory: territoryText(owner.territories), contacts }, needs: [],
    });
  });

  // New FBC / OM people.
  newStaff.forEach((person) => {
    const key = `add:staff:${person.email}`;
    if (held(key)) return;
    adds.push({
      key, keepKey: key, kind: "staff", title: person.name, field: `New ${roleText(person.roles)}`,
      after: `${person.email} · ${person.stores.length} store${person.stores.length === 1 ? "" : "s"}`,
      record: { name: person.name, role: roleText(person.roles), email: person.email, contacts: [{ type: "email", value: person.email }] }, needs: [],
    });
  });

  // New emails / phones and territories of existing franchisees (contacts are only ever added, never removed).
  ownerUpdates.forEach(({ row, emails, phones, territories }) => {
    const saved = contactsOf(row);
    const savedEmails = new Set(saved.filter((contact) => contact.type === "email").map((contact) => String(contact.value || "").trim().toLowerCase()));
    const savedPhones = new Set(saved.map((contact) => phoneKey(contact.value)).filter((digits) => digits.length === 10));
    emails.filter((email) => !savedEmails.has(email)).forEach((email) => {
      const keepKey = `add:email:${email}`;
      if (held(keepKey)) return;
      adds.push({ key: `add:contact:${row.id}:email:${email}`, keepKey, kind: "contact", franchiseeId: row.id, title: row.name, field: "Email", after: email, contact: { type: "email", value: email }, needs: [] });
    });
    phones.filter((item) => !savedPhones.has(phoneKey(item.phone))).forEach((item) => {
      const keepKey = `add:phone:${phoneKey(item.phone)}`;
      if (held(keepKey)) return;
      adds.push({ key: `add:contact:${row.id}:${item.type}:${phoneKey(item.phone)}`, keepKey, kind: "contact", franchiseeId: row.id, title: row.name,
        field: item.type === "cell" ? "Cell phone" : "Other phone", after: item.phone, contact: { type: item.type, value: item.phone }, needs: [] });
    });
    const current = territorySet(row.territory);
    const missing = [...territories].filter((territory) => !current.has(territory));
    if (missing.length) {
      const key = `change:franchisee:${nameKey(row.name)}:territory`;
      if (!held(key)) {
        changes.push({ key, keepKey: key, kind: "franchisee", franchiseeId: row.id, title: row.name, field: "Territory", before: String(row.territory || ""),
          after: territoryText(new Set([...current, ...missing])), territories: missing, needs: [] });
      }
    }
  });

  // An FBC who now also covers stores as OM (or the other way round).
  roleUpdates.forEach(({ row, roles }) => {
    const after = roleText(roles);
    const key = `change:staff:${emailsOfRow(row)[0] || row.id}:role`;
    if (after === row.role || held(key)) return;
    changes.push({ key, keepKey: key, kind: "staff", staffId: row.id, title: row.name, field: "Role", before: String(row.role || ""), after, roles: [...roles], needs: [] });
  });

  // Deletes: offered only, never ticked by default.
  const issuesOf = (num) => (ctx.issues || []).filter((item) => String(item.store_num) === num).length;
  const onboardingOf = (num) => (ctx.onboarding || []).filter((item) => String(item.store_num) === num).length;
  const callsOf = (num) => (ctx.callLogs || []).filter((item) => String(item.store_num) === num).length;
  const storeDeletes = ctx.stores.filter((store) => store.num != null && !combined.stores.has(String(store.num))).map((store) => {
    const num = String(store.num);
    return { key: `delete:store:${num}`, keepKey: `delete:store:${num}`, kind: "store", id: store.id, num, title: `Store ${num}`,
      sub: [frById.get(store.franchisee_id)?.name, [store.address, store.city].filter(Boolean).join(", ")].filter(Boolean).join(" · "),
      issues: issuesOf(num), onboarding: onboardingOf(num), calls: callsOf(num) };
  }).filter((item) => !held(item.keepKey)).sort((a, b) => compareNumbers(a.num, b.num));

  // Franchisees left with no store: stores in the files go to their file owner, the others stay with their owner.
  // A store offered for deletion doesn't count, but its owner is then only deleted if that store is deleted too.
  const owning = new Set();
  const onlyDeletable = new Map(); // franchisee id -> store numbers offered for deletion
  const offered = new Set(storeDeletes.map((item) => item.num));
  ctx.stores.forEach((store) => {
    const num = String(store.num ?? "");
    if (offered.has(num)) {
      const id = String(store.franchisee_id);
      if (!onlyDeletable.has(id)) onlyDeletable.set(id, []);
      onlyDeletable.get(id).push(num);
      return;
    }
    owning.add(String(combined.stores.has(num) ? ownerOfStore.get(num) ?? store.franchisee_id : store.franchisee_id));
  });
  const franchiseeDeletes = ctx.franchisees.filter((row) => !owning.has(String(row.id))).map((row) => {
    const key = `delete:franchisee:${nameKey(row.name)}`;
    const left = onlyDeletable.get(String(row.id)) || [];
    const sub = left.length ? `Owns store ${left.join(", ")} (offered for deletion above) — kept unless ${left.length === 1 ? "that store is" : "those stores are"} deleted too`
      : ctx.stores.some((store) => same(store.franchisee_id, row.id)) ? "Its stores move to other owners in this sync" : "No stores";
    return { key, keepKey: key, kind: "franchisee", id: row.id, title: row.name || "(no name)", sub };
  }).filter((item) => !held(item.keepKey)).sort((a, b) => a.title.localeCompare(b.title));

  // FBC / OM named on no store of the files.
  const staffDeletes = ctx.staff.filter((row) => !staffInFiles.has(row.id)).map((row) => {
    const key = `delete:staff:${emailsOfRow(row)[0] || `id${row.id}`}`;
    const stillOn = ctx.stores.filter((store) => store.fbc_id === row.id || store.om_id === row.id).length;
    return { key, keepKey: key, kind: "staff", id: row.id, title: row.name || "(no name)", sub: [row.role, emailsOfRow(row)[0]].filter(Boolean).join(" · "), stillOn };
  }).filter((item) => !held(item.keepKey)).sort((a, b) => a.title.localeCompare(b.title));

  const byStore = (a, b) => compareNumbers(a.num || "", b.num || "") || String(a.title).localeCompare(String(b.title)) || String(a.field).localeCompare(String(b.field));
  return {
    adds: adds.sort((a, b) => ["franchisee", "staff", "store", "contact"].indexOf(a.kind) - ["franchisee", "staff", "store", "contact"].indexOf(b.kind) || byStore(a, b)),
    changes: changes.sort(byStore),
    deletes: { stores: storeDeletes, franchisees: franchiseeDeletes, staff: staffDeletes },
    notes,
    kept,
    fileStores: combined.stores.size,
  };
}

/** Keys of the items that can't be saved because a new record they need is not ticked. */
export function blockedKeys(plan, selected) {
  const blocked = new Set();
  [...plan.adds, ...plan.changes].forEach((item) => {
    if (item.needs.some((need) => !selected.has(need))) blocked.add(item.key);
  });
  return blocked;
}
