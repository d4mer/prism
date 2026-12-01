import path from "node:path";
import { existsSync } from "node:fs";
import express, { type Express, type RequestHandler, type Router } from "express";
import cors from "cors";
import swaggerUi from "swagger-ui-express";
import type { KnowledgeBase } from "@prism/core";
import { mcpRouter } from "./mcp/http.js";
import { browseRouter } from "./api/browse.js";
import { chatRouter } from "./api/chat.js";
import { registryRestRouter } from "./api/registry-rest.js";
import { buildOpenApiDocument } from "./openapi/generate.js";
import type { MemoryHost, ResolvedMemory } from "./host.js";

export interface AppOptions {
  /** Built web UI to serve, when present. */
  webDist?: string;
  /** Profile-management routes, mounted at /admin. */
  admin?: Router;
}

/**
 * The HTTP application: /mcp and /api are served from whichever memory the
 * host resolves the request to, so the same wiring covers one bundle and
 * many profiles.
 */
export function buildApp(host: MemoryHost, options: AppOptions = {}): Express {
  const app = express();

  // Reflect the request origin; expose Mcp-Session-Id so browser MCP clients can
  // read it back off the initialize response.
  app.use(
    cors({
      origin: true,
      exposedHeaders: ["Mcp-Session-Id"],
      allowedHeaders: [
        "Content-Type",
        "Accept",
        "Authorization",
        "Mcp-Session-Id",
        "Mcp-Protocol-Version",
        "Last-Event-ID",
      ],
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
    })
  );
  app.use(express.json({ limit: "4mb" }));

  // Routers close over one KnowledgeBase, so build them once per memory and
  // dispatch each request to the set belonging to the memory it resolved to.
  const routers = new WeakMap<KnowledgeBase, { mcp: Router; api: Router; v1: Router }>();
  const routersFor = (kb: KnowledgeBase) => {
    let set = routers.get(kb);
    if (!set) {
      set = {
        mcp: mcpRouter(kb),
        api: express.Router().use(browseRouter(kb)).use(chatRouter(kb)),
        // Versioned REST API (PRISM-17): the same browse/chat endpoints plus
        // the write/link/lint operations the unversioned /api never had, and
        // a spec generated from the tool registry rather than hand-maintained.
        v1: express.Router().use(browseRouter(kb)).use(chatRouter(kb)).use(registryRestRouter(kb)),
      };
      routers.set(kb, set);
    }
    return set;
  };
  const memoryOf = (res: express.Response) => res.locals.memory as ResolvedMemory;

  const authenticate: RequestHandler = (req, res, next) => host.authenticate(req, res, next);

  app.use("/mcp", authenticate, (req, res, next) => routersFor(memoryOf(res).kb).mcp(req, res, next));

  // Which memory this caller is talking to — lets the UI label the profile.
  app.get("/api/profile", authenticate, (_req, res) => {
    res.json({ mode: host.mode, profile: memoryOf(res).profile });
  });
  app.use("/api", authenticate, (req, res, next) => routersFor(memoryOf(res).kb).api(req, res, next));

  // Versioned REST API (PRISM-17). The spec is generated from the tool
  // registry, so it isn't per-memory, but it sits behind the same auth as
  // the data routes (mount order: auth runs, docs router declines, the
  // per-memory dispatch router answers).
  const v1Docs = express
    .Router()
    .get("/openapi.json", (_req, res) => {
      res.json(buildOpenApiDocument());
    })
    .use(
      "/docs",
      swaggerUi.serve,
      swaggerUi.setup(buildOpenApiDocument(), { customSiteTitle: "Prism API" })
    );
  app.use("/api/v1", authenticate, v1Docs);
  app.use("/api/v1", (req, res, next) => routersFor(memoryOf(res).kb).v1(req, res, next));

  if (options.admin) app.use("/admin", options.admin);

  // Serve the built web UI in production (single container), with SPA fallback.
  const webDist = options.webDist;
  if (webDist && existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/(api|mcp|admin)).*/, (_req, res) => {
      res.sendFile(path.join(webDist, "index.html"));
    });
  }

  return app;
}
