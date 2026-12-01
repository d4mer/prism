import { tool } from "ai";
import type { KnowledgeBase } from "../okf/index.js";
import {
  CORE_TOOLS,
  READ_TOOL_NAMES,
  WRITE_TOOL_NAMES,
  type ToolContext,
  type ToolDefinition,
} from "../registry/index.js";
import type { TraceRecorder } from "./trace.js";

// Public re-export: formatTree's home moved to registry/format-tree.ts
// (PRISM-12, so both the agent loop and future adapters share it), but the
// agent package's public import path is unchanged.
export { formatTree } from "../registry/format-tree.js";

/**
 * Render one registry definition into an `ai`-SDK tool bound to a bundle
 * and a call context. This is the ENTIRE adapter — a registry entry's
 * description and inputSchema pass straight through, and execute is a
 * direct call to the same handler every other adapter will call.
 */
function toAiTool(def: ToolDefinition, kb: KnowledgeBase, ctx: ToolContext) {
  return tool({
    description: def.description,
    inputSchema: def.inputSchema,
    execute: (input: unknown) => def.handler(kb, input, ctx),
  });
}

function toolsByName(names: readonly string[], kb: KnowledgeBase, ctx: ToolContext) {
  const defs = CORE_TOOLS.filter((def) => names.includes(def.name));
  return Object.fromEntries(defs.map((def) => [def.name, toAiTool(def, kb, ctx)]));
=======
const frontmatterSchema = z
  .object({
    type: z.string().min(1).describe("Concept kind, e.g. 'API Endpoint'. Required."),
    title: z.string().optional(),
    description: z.string().optional().describe("One-line summary"),
    resource: z.string().optional().describe("Canonical URI of the underlying asset"),
    tags: z.array(z.string()).optional(),
  })
  .passthrough()
  .describe("YAML frontmatter. Additional producer-defined keys are allowed.");

/**
 * Per-key frontmatter patch values (merge semantics): the key's expected scalar/list
 * type, or null to delete the key. Previously this was `z.record(z.unknown())`, which
 * let models serialize plain objects into YAML frontmatter and corrupt the bundle (#39).
 */
export const frontmatterPatchSchema = z
  .object({
    type: z.string().min(1).nullable().optional().describe("Concept kind, e.g. 'API Endpoint'"),
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional().describe("One-line summary"),
    resource: z.string().nullable().optional().describe("Canonical URI of the underlying asset"),
    tags: z.array(z.string()).nullable().optional(),
  })
  .passthrough()
  .refine(
    (v) => findPlainObjectKeys(v).length === 0,
    "Frontmatter values must be scalars or arrays of scalars, never plain objects (e.g. pass 'Description text', not { __type: 'string', __value: ... }). Set a key to null to remove it."
  )
  .describe(
    "Frontmatter keys to merge; set a key to null to remove it. Values must be strings, arrays of strings (for tags), or numbers — never objects." +
      " Producer-defined keys are allowed with the same value restrictions."
  );

const logSummary = z
  .string()
  .describe(
    "One past-tense sentence for the update log, with bundle-relative links, e.g. 'Added [Billing API](/apis/billing-api.md).'"
  );

export function buildReadTools(kb: KnowledgeBase, trace?: TraceRecorder) {
  return {
    search_knowledge: tool({
      description:
        "Search the knowledge base by keywords, optionally filtered by concept type and/or tags. Returns ranked hits with paths and snippets. NOTE: matching is keyword-based, not semantic — a miss does NOT mean the knowledge is absent; it may be worded differently.",
      inputSchema: z.object({
        query: z.string().describe("Keywords to search for. May be empty when filtering by type/tags only."),
        type: z.string().optional().describe("Exact concept type filter"),
        tags: z.array(z.string()).optional().describe("Require ALL of these tags"),
      }),
      execute: async ({ query, type, tags }) => {
        const hits = await kb.search(query, { type, tags });
        trace?.record("search_knowledge", query, hits.map((h) => h.path));
        if (hits.length > 0) return hits;
        // Keyword miss ≠ knowledge absent. Put the map in the tool result so
        // the model's next step is to read plausible concepts, not give up.
        const tree = formatTree(await kb.listTree());
        return {
          hits: [],
          notice:
            "No keyword matches — but this search is literal, not semantic. The knowledge may exist under different wording. Before concluding it is absent: (1) retry with 1-2 synonyms or broader terms, (2) review the layout below and read_concept ANY concept whose type, name, or description could plausibly relate to the question.",
          bundle_layout: tree,
        };
      },
    }),
    read_concept: tool({
      description: "Read one concept document in full: frontmatter and markdown body.",
      inputSchema: z.object({ path: conceptPath }),
      execute: async ({ path }) => {
        const c = await kb.readConcept(path);
        trace?.record("read_concept", c.path, [c.path]);
        return { path: c.path, frontmatter: c.frontmatter, body: c.body };
      },
    }),
    list_directory: tool({
      description:
        "List the bundle's directory tree with concept types/titles/descriptions. Use to understand structure and decide where new concepts belong.",
      inputSchema: z.object({}),
      execute: async () => {
        trace?.record("list_directory", "", []);
        return formatTree(await kb.listTree());
      },
    }),
    lint_knowledge: tool({
      description:
        "Graph health check: orphaned concepts (nothing links to them) and broken links. Use to find what needs wiring into the graph or fixing.",
      inputSchema: z.object({}),
      execute: async () => {
        trace?.record("lint_knowledge", "", []);
        return kb.lint();
      },
    }),
  };
}

export function buildWriteTools(kb: KnowledgeBase, filesChanged: Set<string>, trace?: TraceRecorder) {
  return {
    write_concept: tool({
      description:
        "Create a new concept or fully overwrite an existing one. Frontmatter must include a non-empty 'type'. index.md and log.md maintenance is automatic — never write those.",
      inputSchema: z.object({
        path: conceptPath,
        frontmatter: frontmatterSchema,
        body: z.string().describe("Markdown body (no frontmatter block)"),
        log_summary: logSummary,
      }),
      execute: async ({ path, frontmatter, body, log_summary }) => {
        const c = await kb.writeConcept(path, frontmatter, body, log_summary);
        filesChanged.add(c.path);
        recordHotWrite(kb, c.path);
        trace?.record("write_concept", c.path, [c.path], true);
        return { written: c.path };
      },
    }),
    patch_concept: tool({
      description:
        "Targeted update of an existing concept: merge frontmatter keys (null deletes a key) and/or replace one heading body section (any level, H1-H6). Prefer this over write_concept for small edits.",
      inputSchema: z.object({
        path: conceptPath,
        frontmatter: frontmatterPatchSchema.optional(),
        replace_section: z
          .object({
            heading: z
              .string()
              .min(1)
              .describe("Heading name (any level, # through ######), e.g. 'Schema'. Must be non-empty — to replace the whole body use replace_body instead."),
            content: z.string().describe("New content for that section"),
          })
          .optional(),
        replace_body: z
          .string()
          .optional()
          .describe("Replace the entire markdown body (frontmatter untouched). Use for restructuring; prefer replace_section for targeted edits."),
        log_summary: logSummary,
      }),
      execute: async ({ path, frontmatter, replace_section, replace_body, log_summary }) => {
        const c = await kb.patchConcept(
          path,
          {
            frontmatter,
            replaceSection: replace_section
              ? { heading: replace_section.heading, content: replace_section.content }
              : undefined,
            replaceBody: replace_body,
          },
          log_summary
        );
        filesChanged.add(c.path);
        recordHotWrite(kb, c.path);
        trace?.record("patch_concept", c.path, [c.path], true);
        return { patched: c.path };
      },
    }),
    delete_concept: tool({
      description:
        "Permanently delete a concept file. Prefer deprecation (tag 'deprecated' via patch_concept) unless content is wrong/harmful or deletion was explicitly requested.",
      inputSchema: z.object({
        path: conceptPath,
        log_summary: logSummary,
      }),
      execute: async ({ path, log_summary }) => {
        await kb.deleteConcept(path, log_summary);
        filesChanged.add(path);
        recordHotDelete(kb, path);
        trace?.record("delete_concept", path, [path], true);
        return { deleted: path };
      },
    }),
  };
}

/**
 * The internal agent's read-only tools. Every entry is a direct render of a
 * registry/index.ts definition (PRISM-12) — the agent tool loop and every
 * future external adapter are provably driven by the same definitions.
 */
export function buildReadTools(kb: KnowledgeBase, trace?: TraceRecorder, readVersions?: Map<string, string>) {
  return toolsByName(READ_TOOL_NAMES, kb, { trace, readVersions });
}

/**
 * The internal agent's write tools, rendered from the same registry. Pass
 * the SAME readVersions map given to buildReadTools so writes are guarded
 * against changes made by other writers since the agent read a concept
 * (PRISM-27).
 */
export function buildWriteTools(
  kb: KnowledgeBase,
  filesChanged: Set<string>,
  trace?: TraceRecorder,
  readVersions?: Map<string, string>
) {
  return toolsByName(WRITE_TOOL_NAMES, kb, { trace, filesChanged, readVersions });
}
