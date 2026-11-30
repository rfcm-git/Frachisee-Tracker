/*
 * AI connections, both behind an API key (Authorization: Bearer ftk_...):
 *   /api/mcp           MCP connector (Streamable HTTP, JSON responses) for Claude Desktop / Claude Code / MCP clients
 *   /api/ai/v1/...     plain REST: GET /tools, POST /tools/:name, GET /openapi.json (Open WebUI and other local AI apps)
 * Both run the same tools (src/ai/tools.js), so the rules are identical whichever way an AI connects.
 */
import express, { Router } from "express";
import { ApiError, errorBody } from "../errors.js";
import { requireAccess, requireApiKey, ACCESS_RANK } from "../ai/auth.js";
import { newOpId } from "../ai/changes.js";
import { GUIDE } from "../ai/schema.js";
import { TOOLS, toolByName } from "../ai/tools.js";
import { validate } from "../ai/validate.js";

const SERVER_INFO = { name: "franchisee-tracker", title: "Franchisee Tracker", version: "1.0.0" };
const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const AI_JSON_LIMIT = "1mb";

const toolsFor = (key) => TOOLS.filter((tool) => (ACCESS_RANK[key.access] || 0) >= ACCESS_RANK[tool.access]);

/** Runs one tool for a key. Throws ApiError on refusal or failure. */
export async function runTool({ db, req }, name, args) {
  const tool = toolByName(name);
  if (!tool) throw new ApiError(404, `Unknown tool: ${name}`, { code: "UNKNOWN_TOOL" });
  requireAccess(req.aiKey, tool.access);
  const input = args ?? {};
  validate(tool.inputSchema, input);
  const op = { opId: newOpId(), keyId: req.aiKey.id, actor: req.aiActor };
  return tool.run({ db, key: req.aiKey, op }, input);
}

/** Browsers on other sites may not call the AI endpoints (also blocks DNS-rebinding attacks on a local server). */
function sameOriginOnly(config) {
  const allowed = new Set(config.corsOrigins);
  return (req, _res, next) => {
    const origin = req.headers.origin;
    next(origin && !allowed.has(origin) ? new ApiError(403, "Requests from other websites are not allowed", { code: "ORIGIN" }) : undefined);
  };
}

function openApi(req, key) {
  const base = `${req.protocol}://${req.get("host")}/api/ai/v1`;
  const paths = {};
  for (const tool of toolsFor(key)) {
    paths[`/tools/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.title,
        description: tool.description,
        requestBody: { required: true, content: { "application/json": { schema: tool.inputSchema } } },
        responses: { 200: { description: "Result", content: { "application/json": { schema: { type: "object" } } } } },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Franchisee Tracker", version: SERVER_INFO.version, description: GUIDE },
    servers: [{ url: base }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    security: [{ bearer: [] }],
    paths,
  };
}

export function aiRouter(db, config) {
  const router = Router();
  router.use(sameOriginOnly(config), express.json({ limit: AI_JSON_LIMIT }), requireApiKey(db, config));

  router.get("/", (req, res) => {
    res.json({ ...SERVER_INFO, access: req.aiKey.access, guide: GUIDE, tools: toolsFor(req.aiKey).map(({ name, title }) => ({ name, title })) });
  });

  router.get("/openapi.json", (req, res) => res.json(openApi(req, req.aiKey)));

  router.get("/tools", (req, res) => {
    res.json({ tools: toolsFor(req.aiKey).map(({ name, title, description, inputSchema, access }) => ({ name, title, description, access, inputSchema })) });
  });

  router.post("/tools/:name", async (req, res) => {
    res.json(await runTool({ db, req }, req.params.name, req.body));
  });

  return router;
}

/* ------------------------------------------------------------------ MCP (JSON-RPC 2.0 over HTTP, stateless) */

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

const toolResult = (data, isError = false) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
  ...(isError ? { isError: true } : { structuredContent: data && typeof data === "object" && !Array.isArray(data) ? data : { result: data } }),
});

async function handleRpc({ db, req }, message) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return rpcError(message?.id, -32600, "Invalid request");
  const { id, method } = message;
  const params = message.params && typeof message.params === "object" ? message.params : {};
  const isNotification = id === undefined;
  // A notification gets no answer and never runs anything (a tool call must have an id).
  if (isNotification) return null;
  if (method.startsWith("notifications/")) return rpcError(id, -32600, "Notifications must not have an id");

  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: GUIDE,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: toolsFor(req.aiKey).map(({ name, title, description, inputSchema, access }) => ({
          name, title, description, inputSchema,
          annotations: { readOnlyHint: access === "read", destructiveHint: access === "full", idempotentHint: access === "read", openWorldHint: false },
        })),
      });
    case "tools/call": {
      try {
        return rpcResult(id, toolResult(await runTool({ db, req }, params.name, params.arguments)));
      } catch (error) {
        if (!(error instanceof ApiError) && !(error?.status < 500)) console.error(error);
        const message = error instanceof ApiError || error?.status < 500 ? error.message : "Internal server error";
        return rpcResult(id, toolResult({ error: message, code: error?.code }, true));
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export function mcpRouter(db, config) {
  const router = Router();
  router.use(sameOriginOnly(config), express.json({ limit: AI_JSON_LIMIT }));

  // No server-to-client stream and no sessions: every request stands alone (works on serverless hosts).
  router.get("/", (_req, res) => res.status(405).set("Allow", "POST").json(errorBody({ message: "Use POST", code: "METHOD" })));
  router.delete("/", (_req, res) => res.status(405).set("Allow", "POST").end());

  router.post("/", (req, res, next) => {
    // Without a valid key, answer 401 with WWW-Authenticate so MCP clients ask for the key.
    res.setHeader("WWW-Authenticate", 'Bearer realm="franchisee-tracker"');
    next();
  }, requireApiKey(db, config), async (req, res) => {
    const body = req.body;
    if (Array.isArray(body)) return res.status(400).json(rpcError(null, -32600, "Batches are not supported"));
    const reply = await handleRpc({ db, req }, body);
    if (!reply) return res.status(202).end();
    res.json(reply);
  });

  return router;
}
