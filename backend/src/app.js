/* The Express app. It does not listen here, so tests and serverless hosts can import it. */
import cors from "cors";
import express from "express";
import { requireAdmin, requireUser } from "./auth/middleware.js";
import { ApiError, errorBody } from "./errors.js";
import { accountsRouter } from "./routes/accounts.js";
import { aiRouter, mcpRouter } from "./routes/ai.js";
import { aiAdminRouter, changesRouter } from "./routes/aiAdmin.js";
import { authRouter } from "./routes/auth.js";
import { settingsRouter } from "./routes/settings.js";
import { sourceSyncRouter } from "./routes/sourceSync.js";
import { tablesRouter } from "./routes/tables.js";

/**
 * db: a Supabase client (or anything with the same .from() query API).
 * config: see config.js.
 */
export function createApp({ db, config }) {
  const app = express();
  app.disable("x-powered-by");
  // Behind Vercel / a proxy: use X-Forwarded-Proto (Secure cookies) and the visitor's address (login throttling).
  app.set("trust proxy", config.trustProxy ?? false);

  const allowed = new Set(config.corsOrigins);
  app.use(cors({
    // Requests without an Origin (same-site page loads, curl) are allowed; other sites only when listed.
    origin: (origin, done) => done(null, !origin || allowed.has(origin)),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type"],
    maxAge: 600,
  }));
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });

  // AI connections (API keys, not the login cookie). Mounted before the large JSON parser: they take at most 1 MB.
  app.use("/api/mcp", mcpRouter(db, config));
  app.use("/api/ai/v1", aiRouter(db, config));

  // Changes made with the login cookie must come from the tracker itself (or a listed frontend address), not from
  // a form or script on another site, even a sibling subdomain the browser would still send the cookie for.
  app.use("/api", (req, _res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.headers.origin;
    const fetchSite = req.headers["sec-fetch-site"];
    const ownOrigin = `${req.protocol}://${req.get("host")}`;
    const ok = origin ? origin === ownOrigin || allowed.has(origin) : !["cross-site", "same-site"].includes(fetchSite);
    next(ok ? undefined : new ApiError(403, "Requests from other websites are not allowed", { code: "ORIGIN" }));
  });

  app.use(express.json({ limit: config.jsonLimit }));

  // Is the API up, and can it reach the database? (Public: says nothing about the data.)
  app.get("/api/health", async (_req, res) => {
    const { error } = await db.from("franchisees").select("id").limit(1);
    if (error) return res.status(503).json({ ok: false, database: false, ...errorBody({ message: error.message, code: error.code }) });
    res.json({ ok: true, database: true });
  });

  app.use("/api/auth", authRouter(db, config));

  // Everything below needs a signed-in account.
  const signedIn = requireUser(db, config);
  app.use("/api/accounts", signedIn, requireAdmin, accountsRouter(db, config));
  app.use("/api/settings", signedIn, settingsRouter(db));
  app.use("/api/tables", signedIn, tablesRouter(db));
  app.use("/api/ai-access", signedIn, requireAdmin, aiAdminRouter(db, config));
  app.use("/api/changes", signedIn, changesRouter(db));
  app.use("/api/source-sync", signedIn, requireAdmin, sourceSyncRouter(db));

  app.use("/api", (req, _res, next) => next(new ApiError(404, `No endpoint ${req.method} ${req.originalUrl}`, { code: "NOT_FOUND" })));

  // Express recognises error handlers by their four arguments.
  app.use((error, _req, res, _next) => {
    const status = error.status || error.statusCode || 500;
    if (status >= 500 && !(error instanceof ApiError)) console.error(error);
    const body = status < 500 || error instanceof ApiError ? error : { message: "Internal server error", code: "INTERNAL" };
    res.status(status).json(errorBody(body));
  });

  return app;
}
