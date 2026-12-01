import path from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { Bundle, BundleError } from "./bundle.js";
import { LockBusyError, withLock } from "./locks.js";
import { invalidateIndexSummaries, pruneEmptyChain, pruneEmptyDirs, regenerateIndexChain } from "./indexer.js";
import { appendLog, readLog } from "./logger.js";
import { searchBundle, listTypes, type SearchOptions } from "./search.js";
import { validateBundle } from "./validate.js";
import { lintBundle, type LintReport } from "./lint.js";
import { buildGraph, type GraphData } from "./graph.js";
import { findRelated, type RelatedHit, type RelatedOptions } from "./related.js";
import { queryAsOf } from "./asof.js";
import { captureCandidates, planCapture, type CaptureOptions } from "./capture.js";
import { changesSince, type ChangesOptions, type ChangesReport } from "./changes.js";
import { listOpenItems, type OpenItemsOptions, type OpenItemsReport } from "./open-items.js";
import { getTemplate, listTemplates, type ConceptTemplate } from "./templates.js";
import { reviewQueue, type ReviewOptions, type ReviewReport } from "./review.js";
import {
  rebuildSearchIndex as rebuildSearchIndexFile,
  reconcileSearchIndex as reconcileSearchIndexFile,
  searchIndexStatus,
  type IndexStatus,
  type ReconcileOptions,
  type ReconcileReport,
  tryIndexedSearch,
  ensureBundleGitignore,
  indexUpsertConcept,
  indexRemoveConcept,
} from "./search-index.js";
import type {
  Concept,
  ConceptFrontmatter,
  ConformanceReport,
  LogAction,
  LogEntry,
  SearchHit,
  TreeNode,
} from "./types.js";

/** sha256 of a concept file's exact bytes — the version token for optimistic concurrency (PRISM-27). */
export function contentVersion(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * PRISM-27: optional guard against lost updates. When set, the write only
 * happens if the file on disk still has this version (see contentVersion),
 * i.e. nobody changed it since the caller read it. Otherwise BundleError
 * CONFLICT, and nothing is written.
 */
export interface WriteGuard {
  expectedVersion?: string;
}

export interface KnowledgeBaseOptions {
  /** Commit after each mutation. Requires the bundle to be inside a git repo. */
  gitAutocommit?: boolean;
  /** PRISM-27: how long a write waits for another process's write lock (default 15s). */
  writeLockWaitMs?: number;
}

/**
 * The one write-path into the bundle. Spec conformance (index.md, log.md,
 * frontmatter validation, timestamps) is enforced HERE, deterministically —
 * never delegated to the LLM. Mutations are serialized through a queue.
 */
export class KnowledgeBase {
  readonly bundle: Bundle;
  private readonly git: SimpleGit | null;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  /** PRISM-36: set by startIndexWatcher so status can report how freshness is maintained. */
  private indexWatchMode: "watch" | "poll" | "off" = "off";
  private gitignoreEnsured = false;
  /**
   * PRISM-59: bumped whenever bundle content changes: in-band writes, and
   * external edits picked up by reconcile. Lets callers (e.g. the MCP seed
   * overview) cache derived views and know cheaply when they're stale.
   */
  private _generation = 0;

  get generation(): number {
    return this._generation;
  }

  constructor(bundleRoot: string, private readonly options: KnowledgeBaseOptions = {}) {
    this.bundle = new Bundle(bundleRoot);
    this.git = options.gitAutocommit ? simpleGit(this.bundle.root) : null;
  }

  /**
   * Verify autocommit can actually work (issue #21: a missing git binary made
   * GIT_AUTOCOMMIT=true silently commit nothing). Call at startup and fail
   * loudly on the result. A bundle that isn't a repo yet is initialized with
   * a first commit of the current state — that's what the operator asked for.
   */
  async ensureGitReady(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.git) return { ok: true }; // autocommit not requested
    const version = await this.git.version().catch(() => ({ installed: false }));
    if (!version.installed) {
      return {
        ok: false,
        reason:
          "git binary not found in PATH — autocommit cannot work (the official Docker image ships git as of this fix; rebuild/re-pull, or install git)",
      };
    }
    try {
      const isRepo = await this.git.checkIsRepo();
      if (!isRepo) await this.git.init();
      // Environments without a global committer identity (fresh containers,
      // CI) get a repo-local fallback — same identity the Docker image sets
      // at system scope.
      const email = await this.git.raw(["config", "--get", "user.email"]).catch(() => "");
      if (!email.trim()) {
        await this.git.addConfig("user.name", "prism");
        await this.git.addConfig("user.email", "prism@localhost");
      }
      if (!isRepo) {
        // --allow-empty: always produces the commit and proves committing
        // works, independent of staging quirks; the first real mutation's
        // add+commit captures the existing content.
        await this.git.raw(["commit", "--allow-empty", "-m", "chore: initialize memory history"]);
      }
      // Surface identity/ownership problems now, not on the first mutation.
      await this.git.raw(["rev-parse", "--git-dir"]);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  // ── Reads (no queue) ────────────────────────────────────────────────

  readConcept(conceptPath: string): Promise<Concept> {
    return this.bundle.readConcept(conceptPath);
  }

  listTree(dir?: string): Promise<TreeNode> {
    return this.bundle.listTree(dir);
  }

  async search(query: string, options?: SearchOptions): Promise<SearchHit[]> {
    // PRISM-35: try the derived SQLite index first (same results, no scan);
    // fall back to the direct bundle scan if the index is missing/stale/corrupt.
    const indexed = await tryIndexedSearch(this.bundle, query, options);
    if (indexed) return indexed;
    return searchBundle(this.bundle, query, options);
  }

  listTypes(): Promise<string[]> {
    return listTypes(this.bundle);
  }

  readLog(): Promise<LogEntry[]> {
    return readLog(this.bundle);
  }

  validate(): Promise<ConformanceReport> {
    return validateBundle(this.bundle);
  }

  /** Graph health: orphaned concepts + broken links (deterministic, no LLM). */
  lint(): Promise<LintReport> {
    return lintBundle(this.bundle);
  }

  /**
   * Inter-concept link graph (nodes + edges) for visualization. Excludes
   * superseded concepts by default (PRISM-24); pass { includeHistory: true }
   * for the full historical graph.
   */
  graph(options?: { includeHistory?: boolean }): Promise<GraphData> {
    return buildGraph(this.bundle, options);
  }

  /** PRISM-24: the belief set held as of a given date — see okf/asof.ts. */
  asOf(asOfDate: string): Promise<Concept[]> {
    return queryAsOf(this.bundle, asOfDate);
  }

  /**
   * PRISM-47: concepts reachable from `path` via existing link edges,
   * each tagged with its hop distance (default 1 hop). Current-belief-aware
   * by default (PRISM-24), same as search()/graph(). Throws BundleError
   * NOT_FOUND if `path` doesn't exist — the one existence check this
   * feature needs, done once here rather than inside the pure graph walk.
   */
  async related(path: string, options?: RelatedOptions): Promise<RelatedHit[]> {
    const concept = await this.bundle.readConcept(path);
    return findRelated(this.bundle, concept.path, options);
  }

  /**
   * PRISM-53: everything created/updated/superseded/deleted since a point in
   * time ("2026-09-01", "7d", "24h"...), optionally scoped to a subtree.
   * Deterministic; see okf/changes.ts for exactly what each source can and
   * cannot tell us.
   */
  changesSince(since: string, options?: ChangesOptions): Promise<ChangesReport> {
    return changesSince(this.bundle, since, options);
  }

  /** PRISM-58: what to re-check — overdue, untriaged, low-confidence, stale. See okf/review.ts. */
  reviewQueue(options?: ReviewOptions): Promise<ReviewReport> {
    return reviewQueue(this.bundle, options);
  }

  /** PRISM-57: available concept templates (built-ins + bundle /.templates overrides). */
  listTemplates(): Promise<ConceptTemplate[]> {
    return listTemplates(this.bundle);
  }

  /** PRISM-57: one template by name or produced type; throws listing what exists. */
  getTemplate(nameOrType: string): Promise<ConceptTemplate> {
    return getTemplate(this.bundle, nameOrType);
  }

  /** PRISM-56: tracked items (concepts with a `status`), overdue first. See okf/open-items.ts. */
  openItems(options?: OpenItemsOptions): Promise<OpenItemsReport> {
    return listOpenItems(this.bundle, options);
  }

  /**
   * PRISM-35: wipe and fully repopulate the derived SQLite search index from
   * the markdown bundle alone. Routed through the mutation queue so it can't
   * race a concurrent write/patch/delete/supersede.
   */
  rebuildSearchIndex(): Promise<{ count: number; embeddingsKept: number; embeddingsDropped: number }> {
    // PRISM-27: a rebuild deletes and recreates the index file, so it takes the
    // cross-process write lock too, otherwise `prism reindex` could pull the
    // file out from under a running server's incremental index update.
    return this.enqueueWrite(() => rebuildSearchIndexFile(this.bundle));
  }

  /**
   * PRISM-36: bring the derived index back in line with the files after
   * out-of-band edits (editor, git pull). Content-hash based: unchanged
   * files are never rewritten. Runs through the mutation queue so it can't
   * interleave with an in-band write. No-op (indexed:false) without an index.
   */
  reconcileSearchIndex(options?: ReconcileOptions): Promise<ReconcileReport> {
    return this.enqueue(async () => {
      const report = await reconcileSearchIndexFile(this.bundle, options);
      const changed = [...report.added, ...report.updated, ...report.removed];
      if (!report.dryRun && changed.length > 0) {
        // External edits: folder summaries in index.md and anything cached
        // off the generation counter must be recomputed for these paths.
        invalidateIndexSummaries(this.bundle, changed);
        this._generation++;
      }
      return report;
    });
  }

  /**
   * PRISM-59: whole-bundle housekeeping that used to run on EVERY write:
   * remove folder husks (folders left holding only index.md) anywhere in the
   * bundle. Writes now only prune their own folder chain; call this at
   * startup to heal husks created elsewhere (e.g. by hand, or before this
   * change).
   */
  tidy(): Promise<string[]> {
    return this.enqueueWrite(async () => {
      const removed = await pruneEmptyDirs(this.bundle);
      if (removed.length > 0) {
        await regenerateIndexChain(this.bundle, "/");
        this._generation++;
      }
      return removed;
    });
  }

  /** PRISM-36: index freshness for status endpoints (read-only, dry-run diff). */
  async indexStatus(): Promise<IndexStatus & { watcher: "watch" | "poll" | "off" }> {
    return { ...(await searchIndexStatus(this.bundle)), watcher: this.indexWatchMode };
  }

  /** @internal Called by startIndexWatcher. */
  setIndexWatchMode(mode: "watch" | "poll" | "off"): void {
    this.indexWatchMode = mode;
  }

  // ── Mutations (serialized; auto index + log + optional commit) ──────

  writeConcept(
    conceptPath: string,
    frontmatter: ConceptFrontmatter,
    body: string,
    logSummary: string,
    guard?: WriteGuard
  ): Promise<Concept> {
    return this.enqueueWrite(async () => {
      await this.checkGuard(conceptPath, guard);
      const existed = await this.bundle.exists(conceptPath);
      const concept = await this.bundle.writeConcept(conceptPath, frontmatter, body);
      await this.afterMutation(concept.path, existed ? "Update" : "Creation", logSummary, concept);
      return concept;
    });
  }

  patchConcept(
    conceptPath: string,
    changes: Parameters<Bundle["patchConcept"]>[1],
    logSummary: string,
    guard?: WriteGuard
  ): Promise<Concept> {
    return this.enqueueWrite(async () => {
      await this.checkGuard(conceptPath, guard);
      const concept = await this.bundle.patchConcept(conceptPath, changes);
      await this.afterMutation(concept.path, "Update", logSummary, concept);
      return concept;
    });
  }

  deleteConcept(conceptPath: string, logSummary: string, guard?: WriteGuard): Promise<void> {
    return this.enqueueWrite(async () => {
      await this.checkGuard(conceptPath, guard);
      const canonical = this.bundle.toBundlePath(conceptPath);
      await this.bundle.deleteConcept(canonical);
      await this.afterMutation(canonical, "Deletion", logSummary);
    });
  }

  /**
   * PRISM-23: retire a belief and replace it with a new version, atomically.
   * Writes the new concept with `supersedes` pointing at the old one, then
   * patches `superseded_by` onto the old concept pointing at the new one —
   * both PRISM-22 fields, both sides, enforced by the same
   * Bundle.writeConcept validation (existence, self-reference, cycles) that
   * concept_write/concept_patch already go through. Deliberately not built
   * on the generic single-file afterMutation(): this mutation touches two
   * concepts under one log entry, so it does its own bookkeeping pass
   * instead of two separate index/log/commit passes.
   */
  supersede(
    oldPath: string,
    newPath: string,
    newFrontmatter: ConceptFrontmatter,
    newBody: string,
    logSummary: string,
    /** Guards the OLD concept (the one being patched with superseded_by). */
    guard?: WriteGuard
  ): Promise<{ old: Concept; new: Concept }> {
    return this.enqueueWrite(async () => {
      await this.checkGuard(oldPath, guard);
      // Confirms old exists (throws BundleError NOT_FOUND otherwise) and
      // resolves it to its canonical path.
      const oldConcept = await this.bundle.readConcept(oldPath);
      const created = await this.bundle.writeConcept(
        newPath,
        { ...newFrontmatter, supersedes: oldConcept.path },
        newBody
      );
      const updatedOld = await this.bundle.patchConcept(oldConcept.path, {
        frontmatter: { superseded_by: created.path },
      });

      const newDir = path.posix.dirname(created.path);
      const oldDir = path.posix.dirname(updatedOld.path);
      await pruneEmptyChain(this.bundle, newDir);
      if (oldDir !== newDir) await pruneEmptyChain(this.bundle, oldDir);
      this._generation++;
      await regenerateIndexChain(this.bundle, newDir);
      if (oldDir !== newDir) await regenerateIndexChain(this.bundle, oldDir);

      // PRISM-35: keep the derived index in sync with both sides of the
      // supersession — best-effort, never fails the mutation itself.
      try {
        await indexUpsertConcept(this.bundle, created);
        await indexUpsertConcept(this.bundle, updatedOld);
      } catch (err) {
        console.error(`[prism] search index maintenance failed: ${(err as Error).message}`);
      }

      const oldLink = `[${updatedOld.path.split("/").pop()}](${updatedOld.path})`;
      const newLink = `[${created.path.split("/").pop()}](${created.path})`;
      await appendLog(this.bundle, "Supersession", logSummary || `${newLink} supersedes ${oldLink}.`);
      if (this.git) {
        try {
          await this.git.add(".");
          await this.git.commit(
            `supersession: ${logSummary || `${created.path} supersedes ${updatedOld.path}`}`
          );
        } catch (err) {
          // Autocommit is best-effort; the KB write itself already succeeded.
          console.error(`[prism] git autocommit failed: ${(err as Error).message}`);
        }
      }
      return { old: updatedOld, new: created };
    });
  }

  /**
   * PRISM-52: quick capture — file a note from just its text. Path, title,
   * type, tags and provenance are derived deterministically (okf/capture.ts);
   * the collision-free path is allocated INSIDE the mutation queue, so two
   * simultaneous captures with the same title land in two files, never one.
   * Everything after that is the normal single-concept write path
   * (conformance, index.md, log.md, derived index, git autocommit).
   */
  async capture(options: CaptureOptions): Promise<Concept> {
    const template = options.template ? await getTemplate(this.bundle, options.template) : undefined;
    const plan = planCapture(options, template);
    return this.enqueueWrite(async () => {
      let target = "";
      for (const candidate of captureCandidates(plan.stem)) {
        if (!(await this.bundle.exists(candidate))) {
          target = candidate;
          break;
        }
      }
      const concept = await this.bundle.writeConcept(target, plan.frontmatter, plan.body);
      const title = String(concept.frontmatter.title ?? concept.path);
      await this.afterMutation(
        concept.path,
        "Creation",
        `Captured [${title}](${concept.path}) to ${plan.folder}.`,
        concept
      );
      return concept;
    });
  }

  /**
   * PRISM-27: a bundle mutation. Serialized in-process by the queue AND
   * across processes by the bundle write lock (a `prism maintain` run, a
   * second server), held only for this one mutation's critical section.
   * Waits up to 15s for another writer, then fails loudly with LOCKED; a
   * write is never silently dropped.
   */
  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      if (this.git && !this.gitignoreEnsured) {
        // Lock files live in .prism/; never let `git add .` pick them up.
        await ensureBundleGitignore(this.bundle);
        this.gitignoreEnsured = true;
      }
      try {
        return await withLock(this.bundle, "write", fn, { purpose: "write", waitMs: this.options.writeLockWaitMs });
      } catch (err) {
        if (err instanceof LockBusyError) throw new BundleError(err.message, "LOCKED");
        throw err;
      }
    });
  }

  /** PRISM-27: refuse a guarded write when the file changed since the caller read it. */
  private async checkGuard(conceptPath: string, guard?: WriteGuard): Promise<void> {
    if (!guard?.expectedVersion) return;
    const canonical = this.bundle.toBundlePath(conceptPath);
    let raw: string | undefined;
    try {
      raw = await fs.readFile(this.bundle.resolve(canonical), "utf-8");
    } catch {
      raw = undefined;
    }
    if (raw === undefined || contentVersion(raw) !== guard.expectedVersion) {
      throw new BundleError(
        `${canonical} was ${raw === undefined ? "deleted" : "changed"} by another writer since it was read — ` +
          `read it again and re-apply your change (nothing was written)`,
        "CONFLICT"
      );
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.catch(() => {});
    return next;
  }

  private async afterMutation(
    conceptPath: string,
    action: LogAction,
    logSummary: string,
    concept?: Concept
  ): Promise<void> {
    // Sweep husks first (dirs holding only their auto-generated index.md) so
    // the reindex below never resurrects a pruned directory. PRISM-59: only
    // along this concept's own folder chain, which is the only place one
    // mutation can create a husk; the whole-bundle sweep is tidy(), run at
    // startup.
    await pruneEmptyChain(this.bundle, path.posix.dirname(conceptPath));
    await regenerateIndexChain(this.bundle, path.posix.dirname(conceptPath));
    this._generation++;

    // PRISM-35: keep the derived search index in sync with in-band writes.
    // Best-effort (mirrors git autocommit below) — the bundle write itself
    // already succeeded and must not be undone by index-maintenance failure.
    try {
      if (action === "Deletion") {
        await indexRemoveConcept(this.bundle, conceptPath);
      } else if (concept) {
        await indexUpsertConcept(this.bundle, concept);
      }
    } catch (err) {
      console.error(`[prism] search index maintenance failed: ${(err as Error).message}`);
    }

    const linked = `[${conceptPath.split("/").pop()}](${conceptPath})`;
    await appendLog(this.bundle, action, logSummary || `${action} of ${linked}.`);
    if (this.git) {
      try {
        await this.git.add(".");
        await this.git.commit(`${action.toLowerCase()}: ${logSummary || conceptPath}`);
      } catch (err) {
        // Autocommit is best-effort; the KB write itself already succeeded.
        console.error(`[prism] git autocommit failed: ${(err as Error).message}`);
      }
    }
  }
}
