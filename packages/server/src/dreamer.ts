import { parseDuration, runDream, withMaintenanceLock, type KnowledgeBase } from "@prism/core";

const MIN_INTERVAL_MS = 5 * 60_000;

/** A memory the dreamer should consolidate; `label` names it in the logs. */
export interface DreamTarget {
  kb: KnowledgeBase;
  label: string | null;
}

/**
 * Background dreamer: runs a consolidation pass every DREAM_INTERVAL
 * (e.g. "6h"). Opt-in — unset means no background token spend. The first
 * run happens one interval after boot, never at startup. With several
 * memories hosted, they are dreamed one after another, never in parallel:
 * a local model serves one run at a time.
 */
export function startDreamer(targets: () => Promise<DreamTarget[]>): void {
  const raw = process.env.DREAM_INTERVAL;
  const interval = parseDuration(raw);
  if (!interval) {
    if (raw) console.error(`[prism] invalid DREAM_INTERVAL "${raw}" — dreaming disabled`);
    else console.log("[prism] dreaming: disabled (set DREAM_INTERVAL, e.g. 6h, to enable)");
    return;
  }
  const every = Math.max(interval, MIN_INTERVAL_MS);
  console.log(`[prism] dreaming: every ${raw}${every !== interval ? " (clamped to 5m minimum)" : ""}`);

  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return; // never overlap dreams
    busy = true;
    try {
      // PRISM-27: never overlap a `prism maintain` run from cron (or another server).
      for (const { kb, label } of await targets()) {
        const tag = label ? ` [${label}]` : "";
        try {
          const outcome = await withMaintenanceLock(kb.bundle, "server dream (DREAM_INTERVAL)", () => runDream(kb));
          if (!outcome.ran) {
            console.log(`[prism] dream skipped${tag}: ${outcome.reason}`);
            continue;
          }
          const report = outcome.result;
          if (report.ran) {
            console.log(
              `[prism] dream complete${tag}: ${report.filesChanged?.length ?? 0} file(s) changed — ${truncate(report.summary ?? "", 200)}`
            );
          } else {
            console.log(`[prism] dream skipped${tag}: ${report.reason}`);
          }
        } catch (err) {
          console.error(`[prism] dream failed${tag}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      console.error(`[prism] dream failed: ${(err as Error).message}`);
    } finally {
      busy = false;
    }
  }, every);
  timer.unref(); // never keep the process alive just to dream
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
