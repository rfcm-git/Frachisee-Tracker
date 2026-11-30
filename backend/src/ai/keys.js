/*
 * API keys for AI connections (api_keys table).
 * A key is "ftk_" + 43 random characters (256 bits). Only its SHA-256 fingerprint is stored, so a copy of the
 * database does not reveal any key; the full key is shown once, when it is made.
 */
import { createHash, randomBytes } from "node:crypto";
import { ApiError, badRequest, dbError } from "../errors.js";

export const KEYS_TABLE = "api_keys";
export const ACCESS_LEVELS = ["read", "write", "full"];
const KEY_PATTERN = /^ftk_[A-Za-z0-9_-]{43}$/;
const PREFIX_LENGTH = 12;
const MAX_KEYS = 50;

const PUBLIC_COLUMNS = "id,name,key_prefix,access,active,expires_at,created_by,created_at,last_used_at,updated_at";

function notSetUp(error) {
  const code = String(error?.code || "");
  return code === "PGRST205" || code === "42P01";
}

function check({ data, error }) {
  if (!error) return data;
  if (notSetUp(error)) throw new ApiError(503, "AI access is not set up yet: run backend/sql/03-ai-access.sql in Supabase.", { code: "AI_NOT_SET_UP" });
  throw dbError(error);
}

export const looksLikeKey = (value) => typeof value === "string" && KEY_PATTERN.test(value);

export const fingerprint = (key) => createHash("sha256").update(key).digest("hex");

export function generateKey() {
  return `ftk_${randomBytes(32).toString("base64url")}`;
}

/** What the API returns for a key (never the hash). */
export const publicKey = (row) => row && ({
  id: row.id,
  name: row.name,
  prefix: row.key_prefix,
  access: row.access,
  active: row.active !== false,
  expiresAt: row.expires_at || null,
  createdBy: row.created_by ?? null,
  createdAt: row.created_at || null,
  lastUsedAt: row.last_used_at || null,
});

const cleanName = (value) => {
  const name = String(value ?? "").trim().slice(0, 60);
  if (!name) throw badRequest("Give the key a name, e.g. Claude or Local AI");
  return name;
};

const checkAccess = (value) => {
  if (!ACCESS_LEVELS.includes(value)) throw badRequest("Access must be read, write or full");
  return value;
};

/** Expiry from a number of days (0 / empty = never). */
function expiryFrom(days, now = Date.now()) {
  if (days === undefined || days === null || days === "" || Number(days) === 0) return null;
  const value = Number(days);
  if (!Number.isInteger(value) || value < 1 || value > 3650) throw badRequest("Expiry must be 1 to 3650 days, or never");
  return new Date(now + value * 86_400_000).toISOString();
}

export async function listKeys(db) {
  return (check(await db.from(KEYS_TABLE).select(PUBLIC_COLUMNS).order("created_at", { ascending: false })) || []).map(publicKey);
}

/** Makes a key. Returns { key: <full key, shown once>, record }. */
export async function createKey(db, actor, { name, access, expiresInDays }) {
  const { count, error } = await db.from(KEYS_TABLE).select("id", { count: "exact", head: true });
  check({ data: null, error });
  if ((count || 0) >= MAX_KEYS) throw badRequest(`At most ${MAX_KEYS} keys: delete keys you no longer use first`);
  const key = generateKey();
  const row = {
    name: cleanName(name),
    access: checkAccess(access ?? "read"),
    expires_at: expiryFrom(expiresInDays),
    key_prefix: key.slice(0, PREFIX_LENGTH),
    key_hash: fingerprint(key),
    active: true,
    created_by: actor?.id ?? null,
  };
  const rows = check(await db.from(KEYS_TABLE).insert(row).select(PUBLIC_COLUMNS));
  return { key, record: publicKey(rows[0]) };
}

export async function updateKey(db, id, { name, access, active }) {
  const patch = {};
  if (name !== undefined) patch.name = cleanName(name);
  if (access !== undefined) patch.access = checkAccess(access);
  if (active !== undefined) patch.active = Boolean(active);
  if (!Object.keys(patch).length) throw badRequest("Nothing to change");
  patch.updated_at = new Date().toISOString();
  const rows = check(await db.from(KEYS_TABLE).update(patch).eq("id", id).select(PUBLIC_COLUMNS));
  if (!rows?.length) throw new ApiError(404, "That key no longer exists", { code: "KEY_GONE" });
  return publicKey(rows[0]);
}

export async function deleteKey(db, id) {
  check(await db.from(KEYS_TABLE).delete().eq("id", id));
}

/** The stored key row for a presented key, or null. */
export async function findKey(db, key) {
  if (!looksLikeKey(key)) return null;
  return check(await db.from(KEYS_TABLE).select("*").eq("key_hash", fingerprint(key)).maybeSingle()) || null;
}

/** Records use at most once a minute per key (per server instance), so reads don't each cause a write. */
const lastMarked = new Map();
export async function markUsed(db, id, now = Date.now()) {
  if (now - (lastMarked.get(id) || 0) < 60_000) return;
  lastMarked.set(id, now);
  if (lastMarked.size > 1000) lastMarked.clear();
  await db.from(KEYS_TABLE).update({ last_used_at: new Date(now).toISOString() }).eq("id", id);
}
