import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  KnowledgeBase,
  parseDuration,
  resolveFallbackConfig,
  resolveLlmTimeout,
  resolveMaxSteps,
  resolveModelConfig,
  startIndexWatcher,
} from "@prism/core";
import { adminRouter } from "./admin.js";
import { buildApp } from "./app.js";
import { getSeedMemory } from "./mcp/seed.js";
import { exposureWarning } from "./security-warning.js";
import { startDreamer } from "./dreamer.js";
import { profileMemoryHost, singleMemoryHost, type MemoryHost } from "./host.js";
import { ProfileRegistry } from "./profiles.js";

const gitAutocommit = process.env.GIT_AUTOCOMMIT === "true";
// PROFILES_ROOT takes precedence: the Docker image always sets BUNDLE_ROOT.
const profilesRoot = process.env.PROFILES_ROOT;
const bundleRoot = process.env.BUNDLE_ROOT;

if (!profilesRoot && !bundleRoot) {
  console.error("BUNDLE_ROOT (one memory) or PROFILES_ROOT (one memory per profile) is required");
  process.exit(1);
}

/** Autocommit must be able to work before a memory serves requests (issue #21). */
async function requireGitReady(kb: KnowledgeBase, label: string): Promise<void> {
  const gitReady = await kb.ensureGitReady();
  if (!gitReady.ok) {
    throw new Error(`GIT_AUTOCOMMIT=true but autocommit cannot work for ${label}: ${gitReady.reason}`);
  }
}

let host: MemoryHost;
let admin: ReturnType<typeof adminRouter> | undefined;
let serving: string;

try {
  if (profilesRoot) {
    const registry = new ProfileRegistry(profilesRoot, { gitAutocommit });
    const existing = await registry.memories();
    if (gitAutocommit) {
      for (const { name, kb } of existing) await requireGitReady(kb, `profile "${name}"`);
    }
    host = profileMemoryHost(registry);
    serving = `${existing.length} profile(s) from ${registry.root}`;
    console.log("[prism] auth: a profile API key is required for /mcp and /api");
    if (process.env.AUTH_TOKEN) {
      console.error("[prism] AUTH_TOKEN is ignored in profile mode — each profile has its own key");
    }

    const adminToken = process.env.ADMIN_TOKEN;
    if (adminToken) {
      admin = adminRouter(registry, adminToken, async (name) => {
        if (!gitAutocommit) return;
        const created = (await registry.memories()).find((m) => m.name === name);
        if (created) await requireGitReady(created.kb, `profile "${name}"`);
      });
      console.log("[prism] admin: profile management enabled at /admin (ADMIN_TOKEN)");
    } else {
      console.log("[prism] admin: /admin disabled (set ADMIN_TOKEN, or manage profiles with the CLI)");
    }
  } else {
    const kb = new KnowledgeBase(bundleRoot!, { gitAutocommit });
    if (gitAutocommit) await requireGitReady(kb, "the bundle");
    const authToken = process.env.AUTH_TOKEN;
    host = singleMemoryHost(kb, authToken);
    serving = `bundle ${bundleRoot}`;
    console.log(
      authToken
        ? "[prism] auth: bearer token required for /mcp and /api"
        : "[prism] auth: disabled (set AUTH_TOKEN to protect /mcp and /api)"
    );
  }
} catch (err) {
  console.error(`[prism] ${(err as Error).message}`);
  process.exit(1);
}

if (gitAutocommit) console.log("[prism] git autocommit: enabled (bundle history is being recorded)");

startDreamer(async () => (await host.memories()).map(({ kb, profile }) => ({ kb, label: profile })));

// Validate LLM config at startup — log clearly, but don't crash. Tier 0/1
// tools (memory_status, deterministic memory_maintain, and the registry's
// search/read/list/lint/write/patch/delete operations) work with no LLM at
// all. Only Tier 2 operations (memory_query's deep-agent fallback,
// memory_add, memory_update, an unhealthy memory_maintain) need one, and
// they already fail per-request with a clear error via agent.ts's own
// try/catch — they do not need the process to refuse to start.
// TODO(PRISM-14): surface this state to clients (e.g. an MCP resource or
// memory_status field) instead of only a startup log line.
try {
  const primaryConfig = resolveModelConfig();
  console.log(
    `[prism] model: ${primaryConfig.format}:${primaryConfig.model || "auto"} @ ${primaryConfig.baseURL}`
  );
  const fallbackConfig = resolveFallbackConfig();
  if (fallbackConfig) {
    console.log(
      `[prism] fallback: ${fallbackConfig.format}:${fallbackConfig.model || "auto"} @ ${fallbackConfig.baseURL}`
    );
  }
} catch (err) {
  console.warn(`[prism] no LLM configured: ${(err as Error).message}`);
  console.warn(
    "[prism] starting anyway — Tier 0/1 tools (status, lint, search, read, write, patch, delete) work without one. " +
      "Set LLM_API_BASE_URL + LLM_API_KEY + LLM_API_FORMAT + LLM_MODEL to enable memory_query/memory_add/memory_update."
  );
}

const llmTimeout = resolveLlmTimeout();
if (llmTimeout.warning) console.error(`[prism] ${llmTimeout.warning}`);
console.log(`[prism] llm timeout: ${process.env.LLM_TIMEOUT && llmTimeout.ms != null ? process.env.LLM_TIMEOUT.trim() : "none"}`);

const maxSteps = resolveMaxSteps();
if (maxSteps.warning) console.error(`[prism] ${maxSteps.warning}`);
console.log(`[prism] agent max steps: ${maxSteps.steps}`);

const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
const app = buildApp(host, { webDist, admin });

const port = Number(process.env.PORT ?? 3800);
const bindHost = process.env.HOST ?? "0.0.0.0";
app.listen(port, bindHost, () => {
  console.log(`prism serving ${serving} on :${port} (web + /api + /api/v1 + /mcp)`);
  // PRISM-19: tenet 9 is "open on localhost, secured the moment it is
  // exposed" — this is the moment something actually checks that. In profile
  // mode every request needs a key, so there is nothing to warn about.
  const warning =
    host.mode === "single" ? exposureWarning(bindHost, process.env.AUTH_TOKEN, port) : null;
  if (warning) console.warn(warning);

  // PRISM-36: keep the derived search index following out-of-band edits
  // (editor, git pull). Startup reconcile first, then watch; falls back to
  // polling. INDEX_WATCH=false forces polling; INDEX_POLL_INTERVAL (e.g. 60s)
  // tunes it. A no-op until an index exists (search scans files until then).
  const pollIntervalMs = parseDuration(process.env.INDEX_POLL_INTERVAL) ?? undefined;
  void startIndexMaintenance(pollIntervalMs);
});

/** PRISM-59: heal folder husks once at startup (writes only prune their own
 * folder chain now), build/refresh the search index, then warm the MCP
 * overview so the first tool call doesn't pay for it. Per hosted memory. */
async function startIndexMaintenance(pollIntervalMs: number | undefined): Promise<void> {
  for (const { kb, profile } of await host.memories()) {
    const tag = profile ? ` [${profile}]` : "";
    kb.tidy()
      .then((removed) => removed.length > 0 && console.log(`[prism] removed ${removed.length} empty folder(s): ${removed.join(", ")}`))
      .catch((err) => console.error(`[prism] startup tidy failed${tag}: ${(err as Error).message}`))
      .then(() => startIndexWatcher(kb, { watch: process.env.INDEX_WATCH !== "false", pollIntervalMs }))
      .catch((err) => console.error(`[prism] search index watcher failed to start${tag}: ${(err as Error).message}`))
      .then(() => getSeedMemory(kb))
      .catch((err) => console.error(`[prism] seed warm-up failed${tag}: ${(err as Error).message}`));
  }
}
