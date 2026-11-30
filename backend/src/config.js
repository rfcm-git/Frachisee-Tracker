/* Settings read from the environment (backend/.env locally, project settings on Vercel). */

const list = (value) => String(value || "").split(",").map((item) => item.trim()).filter(Boolean);

function proxySetting(env) {
  const value = String(env.TRUST_PROXY ?? "").trim().toLowerCase();
  if (!value) return Boolean(env.VERCEL);
  if (/^(true|yes|on)$/.test(value)) return true;
  if (/^(false|no|off|0)$/.test(value)) return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value; // e.g. "loopback" or a list of proxy addresses (Express trust proxy syntax)
}

export function readConfig(env = process.env) {
  return {
    port: Number(env.PORT) || 4000,
    supabaseUrl: env.SUPABASE_URL || "",
    // The secret key lets only this API reach the database (see backend/sql/02-lock-database.sql).
    // The publishable key still works until that script is run.
    supabaseKey: env.SUPABASE_SECRET_KEY || env.SUPABASE_PUBLISHABLE_KEY || "",
    usingSecretKey: Boolean(env.SUPABASE_SECRET_KEY),
    authSecret: env.AUTH_SECRET || "",
    sessionHours: Number(env.SESSION_HOURS) || 12,
    // First admin account: signing in with these while no accounts exist creates it.
    adminUsername: String(env.ADMIN_USERNAME || "admin").trim().toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || "",
    corsOrigins: list(env.CORS_ORIGINS || "http://localhost:5173"),
    jsonLimit: env.JSON_LIMIT || "25mb",
    // Behind a proxy (Vercel sets VERCEL): believe X-Forwarded-For / -Proto. Elsewhere only when TRUST_PROXY says so
    // (a hop count like 1, or true); otherwise anyone could fake their address to dodge the login lockout.
    trustProxy: proxySetting(env),
    // AI access (API keys). AI_ACCESS=off turns it off at once for every key (emergency switch).
    aiEnabled: !/^(off|false|0|no)$/i.test(String(env.AI_ACCESS || "on").trim()),
    // Keys are refused over plain http, except from this computer. AI_ALLOW_HTTP=true allows http (e.g. a home network).
    aiAllowHttp: /^(true|1|yes|on)$/i.test(String(env.AI_ALLOW_HTTP || "").trim()),
  };
}

/** Names of required settings that are missing or unusable. */
export function missingSettings(config) {
  const missing = [];
  if (!config.supabaseUrl) missing.push("SUPABASE_URL");
  if (!config.supabaseKey) missing.push("SUPABASE_SECRET_KEY");
  if (config.authSecret.length < 32) missing.push("AUTH_SECRET (at least 32 characters)");
  return missing;
}
