/*
 * Guards for AI requests (Authorization: Bearer ftk_...).
 * Checked on every request: AI access switched on, HTTPS, the key exists, is turned on and unexpired,
 * the admin who made it can still sign in, and the key and address are not over their limits.
 */
import { ApiError } from "../errors.js";
import { findById } from "../auth/accounts.js";
import { findKey, markUsed } from "./keys.js";

const BAD_KEY_LIMIT = 20;              // wrong keys from one address...
const BAD_KEY_WINDOW_MS = 10 * 60_000; // ...per 10 minutes, then that address is refused for the rest of the window
const KEY_RATE_LIMIT = 240;            // requests per key per minute (per server instance)

export const ACCESS_RANK = { read: 1, write: 2, full: 3 };
export const ACCESS_LABEL = { read: "read", write: "add and edit", full: "add, edit and delete" };

const unauthorized = (message = "A valid API key is required (Authorization: Bearer ftk_...)") => new ApiError(401, message, { code: "BAD_KEY" });

function windowCounter(limit, windowMs) {
  const hits = new Map();
  return {
    over(id, now = Date.now()) {
      const entry = hits.get(id);
      return Boolean(entry && now - entry.start < windowMs && entry.count >= limit);
    },
    add(id, now = Date.now()) {
      const entry = hits.get(id);
      if (!entry || now - entry.start >= windowMs) {
        hits.delete(id);
        hits.set(id, { start: now, count: 1 });
      } else entry.count += 1;
      // Drop the oldest entries when full, never everything (flooding must not reset a lock).
      while (hits.size > 10_000) hits.delete(hits.keys().next().value);
    },
  };
}

/**
 * Sent from this computer straight to the server, judged by the connection itself. Never true when the server is
 * set to sit behind a proxy (trust proxy), because then every request arrives from the proxy.
 */
const isLoopback = (req) => {
  if (req.app.get("trust proxy")) return false;
  const address = String(req.socket?.remoteAddress || "");
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
};

export function bearerOf(req) {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization || ""));
  return match ? match[1] : null;
}

/** Loads the key into req.aiKey (and req.aiActor), or answers 401 / 403 / 429 / 503. */
export function requireApiKey(db, config) {
  const badKeys = windowCounter(BAD_KEY_LIMIT, BAD_KEY_WINDOW_MS);
  const perKey = windowCounter(KEY_RATE_LIMIT, 60_000);

  return async (req, res, next) => {
    if (!config.aiEnabled) return next(new ApiError(503, "AI access is turned off on this server (AI_ACCESS=off)", { code: "AI_OFF" }));
    if (!req.secure && !config.aiAllowHttp && !isLoopback(req)) {
      return next(new ApiError(403, "Use https: API keys are not accepted over plain http", { code: "HTTPS_REQUIRED" }));
    }
    if (badKeys.over(req.ip)) return next(new ApiError(429, "Too many wrong keys from this address. Try again later.", { code: "LOCKED" }));

    const presented = bearerOf(req);
    const key = presented ? await findKey(db, presented) : null;
    const expired = key?.expires_at && new Date(key.expires_at).getTime() <= Date.now();
    if (!key || key.active === false || expired) {
      badKeys.add(req.ip);
      return next(unauthorized(key ? (expired ? "This API key has expired" : "This API key is turned off") : undefined));
    }
    // A key stops working when the admin who made it is turned off, deleted or no longer an admin.
    const owner = key.created_by == null ? null : await findById(db, key.created_by);
    if (!owner || owner.active === false || owner.role !== "admin") {
      return next(unauthorized("This API key's owner can no longer sign in as an admin. Make a new key."));
    }
    if (perKey.over(key.id)) {
      res.setHeader("Retry-After", "60");
      return next(new ApiError(429, "Too many requests for this key. Wait a minute.", { code: "RATE_LIMIT" }));
    }
    perKey.add(key.id);

    req.aiKey = key;
    req.aiActor = `AI · ${key.name}`;
    markUsed(db, key.id).catch(() => {});
    next();
  };
}

/** Throws 403 unless the key's access level is at least `needed` (read | write | full). */
export function requireAccess(key, needed) {
  if ((ACCESS_RANK[key?.access] || 0) >= ACCESS_RANK[needed]) return;
  throw new ApiError(403, `This API key may not ${ACCESS_LABEL[needed]} records (its access: ${ACCESS_LABEL[key?.access] || "none"}). An admin can change that in Settings → AI access.`, { code: "KEY_ACCESS" });
}
