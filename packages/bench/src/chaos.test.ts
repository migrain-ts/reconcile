import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTestDb } from '@reconcile/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHAOS_HOOK_ENV,
  KillNotFiredError,
  POST_COMMIT_HOOK_ENV,
  diffSnapshots,
  runChaos,
  runPipeline,
  snapshot,
  spawnedPids,
  type KillEvidence,
  type PipelineResult,
  type Snapshot,
  type Timeline,
} from './chaos.js';
import { defaultMix, generateDataset } from './generate.js';

// Same dataset as accuracy.test.ts: 100 000 rows over both files, seed 1.
const SEED = 1;
const TOTAL = 100_000;

let dir = '';
let reference: PipelineResult;

/** Spawned worker pids still alive (signal 0 = existence check). */
function aliveWorkers(): number[] {
  return [...spawnedPids].filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
}

let referenceDigest: Snapshot;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'chaos-100k-'));
  await generateDataset({ seed: SEED, total: TOTAL, mix: defaultMix }, dir);
  await withTestDb(async (pool, url) => {
    reference = await runPipeline({ dbUrl: url, datasetDir: dir, workerEnv: CHAOS_HOOK_ENV });
    referenceDigest = await snapshot(pool, reference.campaignId, reference.runId, { digest: true });
  });
  console.log(`CHAOS reference run: ${reference.wallMs} ms, timeline ${JSON.stringify(reference.timeline)}`);
}, 600_000);

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  expect(spawnedPids.size).toBeGreaterThan(0);
  expect(aliveWorkers()).toEqual([]); // no leaked worker child process
});

type Phase = 'import' | 'pass1' | 'pass3';

function window(t: Timeline, phase: Phase): { start: number; end: number } {
  const w = t.phases[phase];
  if (!w || w.start === null || w.end === null) throw new Error(`timeline has no ${phase} window: ${JSON.stringify(t)}`);
  return { start: w.start, end: w.end };
}
const midpoint = (t: Timeline, phase: Phase): number => {
  const w = window(t, phase);
  return Math.round((w.start + w.end) / 2);
};

interface Case {
  name: string;
  phase: Phase;
  env: Record<string, string>;
  /** First killAfterMs, from the reference timeline. */
  first: () => number;
  /** Non-vacuity at the kill: the dead worker was in the intended window. */
  hit: (k: KillEvidence) => boolean;
  /** Worker processes (default 1); with more, the last spawned one is killed and replaced. */
  workers?: number;
  /** Compare digest snapshots (the 10M path) instead of full ones. */
  digest?: boolean;
}

const holds = (phase: Phase) => (k: KillEvidence) => k.runningJobs.some((j) => j.kind === phase);

const CASES: Case[] = [
  // Midpoint of the reference window; with CHAOS_HOOK_ENV the kill lands inside an open job transaction.
  { name: 'import', phase: 'import', env: CHAOS_HOOK_ENV, first: () => midpoint(reference.timeline, 'import'), hit: holds('import') },
  { name: 'pass1', phase: 'pass1', env: CHAOS_HOOK_ENV, first: () => midpoint(reference.timeline, 'pass1'), hit: holds('pass1') },
  { name: 'pass3', phase: 'pass3', env: CHAOS_HOOK_ENV, first: () => midpoint(reference.timeline, 'pass3'), hit: holds('pass3') },
  // After a pass-1 job COMMITted, before complete(): POST_COMMIT_HOOK_ENV holds every job 200 ms in
  // that window (pass 1 then lasts ~6-7 s); the reference pass-1 start + 1.5 s is well inside it.
  // Evidence: a held pass-1 job already has committed matches while it is still `running`.
  {
    name: 'pass1 after commit, before complete',
    phase: 'pass1',
    env: POST_COMMIT_HOOK_ENV,
    first: () => window(reference.timeline, 'pass1').start + 1500,
    hit: (k) => k.runningJobs.some((j) => j.kind === 'pass1' && j.committedMatches > 0),
  },
  // The 10M configuration (chaos-bench.ts): several worker processes, one killed during pass 3,
  // compared by digest. Results do not depend on the worker count, so the 1-worker reference holds.
  { name: 'pass3, 3 workers, digest', phase: 'pass3', env: CHAOS_HOOK_ENV, first: () => midpoint(reference.timeline, 'pass3'), hit: holds('pass3'), workers: 3, digest: true },
];

const ATTEMPTS = 3;

describe('chaos on the bench dataset (100k rows total, seed 1): SIGKILL a worker, a second one resumes', () => {
  it('reference run completes; the snapshot is complete and the diff sees any change', () => {
    expect(reference.runStatus).toBe('completed');
    expect(reference.kill).toBeNull();
    const s = reference.snapshot;
    expect(s.counts).toMatchObject({ ledger: 51_704, bank: 48_296, distinct_ids: 100_000, run_status: 'completed' });
    expect(s.matches.length).toBeGreaterThan(40_000);
    expect(s.anomalies.length).toBeGreaterThan(10_000);
    expect(s.stats.imported).toBe('100000');
    expect(diffSnapshots(s, structuredClone(s))).toEqual({});
    const changed = structuredClone(s);
    changed.matches[0] = changed.matches[0]!.replace('|auto|', '|proposed|');
    changed.anomalies.pop();
    changed.stats.matched = '1';
    expect(Object.keys(diffSnapshots(s, changed)).sort()).toEqual(['anomalies', 'matches', 'stats']);
  });

  it('digest snapshot (10M-safe): one sha256 per list over the same sorted lines as the full snapshot', () => {
    const s = reference.snapshot;
    const sha = (xs: string[]): string => `sha256:${createHash('sha256').update(xs.join('\n')).digest('hex')} lines=${xs.length}`;
    expect(referenceDigest.matches).toEqual([sha(s.matches)]);
    expect(referenceDigest.anomalies).toEqual([sha(s.anomalies)]);
    expect(referenceDigest.stats).toEqual(s.stats);
    expect(referenceDigest.counts).toEqual(s.counts);
    const changed = structuredClone(referenceDigest);
    changed.matches = [sha(s.matches.slice(1))];
    expect(Object.keys(diffSnapshots(referenceDigest, changed))).toEqual(['matches']);
  });

  for (const c of CASES) {
    it(`kill during ${c.name}: identical results, run completed`, async () => {
      // Timings jitter by a few hundred ms on a loaded machine: when the evidence shows a miss (or
      // the run ended before the kill), retry with the midpoint of the window that run itself
      // observed. Every attempt that killed something must give identical results.
      let killAfterMs = c.first();
      const misses: string[] = [];
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        let hit = false;
        await withTestDb(async (_pool, url) => {
          let r: Awaited<ReturnType<typeof runChaos>>;
          try {
            const ref = c.digest ? { ...reference, snapshot: referenceDigest } : reference;
            r = await runChaos({ datasetDir: dir, killAfterMs, chaosDbUrl: url, reference: ref, workerEnv: c.env, workers: c.workers, digest: c.digest });
          } catch (e) {
            if (!(e instanceof KillNotFiredError)) throw e;
            misses.push(`attempt ${attempt}: ${e.message}`);
            killAfterMs = midpoint(e.timeline, c.phase);
            return;
          }
          const ch = r.chaos;
          console.log(
            `CHAOS ${c.name} attempt ${attempt}: ${JSON.stringify({ killAfterMs, identical: r.identical, wallMs: ch.wallMs, kill: ch.kill, recovery: ch.recovery, logs: ch.logs, timeline: ch.timeline })}`,
          );
          expect(ch.runStatus).toBe('completed');
          expect(r.diff).toEqual({});
          expect(r.identical).toBe(true);
          // Expected in these runs: no handler error, no unique violation (a killed transaction rolls
          // back; a committed one is deleted by job_id before the replay re-inserts), no lease lost
          // (the survivor's jobs keep their heartbeat; the dead worker cannot log).
          expect(ch.logs).toMatchObject({ jobFailed: 0, duplicateKeyRetries: 0, leaseLost: 0 });
          const k = ch.kill!;
          hit = c.hit(k);
          if (!hit) {
            misses.push(
              `attempt ${attempt}: kill at ${k.atMs} ms held ${JSON.stringify(k.runningJobs)}; reference ${c.phase} window ${JSON.stringify(reference.timeline.phases[c.phase])}, this run's ${JSON.stringify(ch.timeline.phases[c.phase])}`,
            );
            killAfterMs = midpoint(ch.timeline, c.phase);
            return;
          }
          if (c.phase === 'import') {
            // A file was mid-way (checkpoint strictly between 0 and its row count) and resumed from it.
            expect(k.imports.some((i) => i.rowsCommitted > 0 && i.rowsCommitted < i.totalRows), JSON.stringify(k.imports)).toBe(true);
            expect(ch.logs.importResumedFrom.some((n) => n > 0), 'an import resumed from a non-zero checkpoint').toBe(true);
          }
          // The killed jobs were re-claimed after their lease expired (attempts > 1) and completed.
          expect(ch.recovery.killedJobsFinal.length).toBeGreaterThan(0);
          expect(ch.recovery.killedJobsFinal.every((j) => j.status === 'done' && j.attempts > 1)).toBe(true);
        });
        if (hit) return;
      }
      throw new Error(`no kill landed during ${c.name} in ${ATTEMPTS} attempts:\n${misses.join('\n')}`);
    }, 600_000);
  }
});
