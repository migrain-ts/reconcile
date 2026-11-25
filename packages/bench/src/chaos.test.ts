import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTestDb } from '@reconcile/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAOS_HOOK_ENV, diffSnapshots, runChaos, runPipeline, type PipelineResult } from './chaos.js';
import { defaultMix, generateDataset } from './generate.js';

// Same dataset as accuracy.test.ts: 100 000 rows over both files, seed 1.
const SEED = 1;
const TOTAL = 100_000;

let dir = '';
let reference: PipelineResult;

/** Worker child processes (node --import tsx src/main.ts) still alive. */
function workerProcesses(): string[] {
  const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return out.split('\n').filter((l) => l.includes('--import tsx src/main.ts'));
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'chaos-100k-'));
  await generateDataset({ seed: SEED, total: TOTAL, mix: defaultMix }, dir);
  await withTestDb(async (_pool, url) => {
    reference = await runPipeline({ dbUrl: url, datasetDir: dir, workerEnv: CHAOS_HOOK_ENV });
  });
  console.log(`CHAOS reference run: ${reference.wallMs} ms, timeline ${JSON.stringify(reference.timeline)}`);
}, 600_000);

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  expect(workerProcesses()).toEqual([]); // no leaked worker child process
});

type Phase = 'import' | 'pass1' | 'pass3';

/** Midpoint of a phase window of a timeline (ms after the first worker child was spawned). */
function midpoint(r: PipelineResult, phase: Phase): number {
  const w = r.timeline.phases[phase];
  if (!w || w.start === null || w.end === null) throw new Error(`timeline has no ${phase} window: ${JSON.stringify(r.timeline)}`);
  return Math.round((w.start + w.end) / 2);
}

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

  for (const phase of ['import', 'pass1', 'pass3'] as const) {
    it(`kill during ${phase}: identical results, run completed`, async () => {
      // killAfterMs = midpoint of the phase window of the reference run (both runs with
      // CHAOS_HOOK_ENV: pass jobs hold their transaction 100 ms, so a pass-1 job is almost always
      // running). Timings still jitter by a few hundred ms on a loaded machine: when the kill
      // evidence shows the worker held no job of the phase, retry with the midpoint of the window
      // that chaos run itself observed. Every attempt, hit or miss, must give identical results.
      let timelineFrom = reference;
      const misses: string[] = [];
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const killAfterMs = midpoint(timelineFrom, phase);
        let hit = false;
        await withTestDb(async (_pool, url) => {
          const r = await runChaos({ datasetDir: dir, killAfterMs, chaosDbUrl: url, reference, workerEnv: CHAOS_HOOK_ENV });
          console.log(
            `CHAOS ${phase} attempt ${attempt}: ${JSON.stringify({ killAfterMs, identical: r.identical, wallMs: r.chaos.wallMs, kill: r.chaos.kill, recovery: r.chaos.recovery, logs: r.chaos.logs, timeline: r.chaos.timeline })}`,
          );
          expect(r.chaos.runStatus).toBe('completed');
          expect(r.diff).toEqual({});
          expect(r.identical).toBe(true);
          const k = r.chaos.kill!;
          // Non-vacuity: the killed worker held a job of the intended phase...
          hit = k.runningJobs.some((j) => j.kind === phase);
          if (!hit) {
            misses.push(
              `attempt ${attempt}: kill at ${k.atMs} ms held ${JSON.stringify(k.runningJobs.map((j) => j.kind))}; reference ${phase} window ${JSON.stringify(reference.timeline.phases[phase])}, this run's ${JSON.stringify(r.chaos.timeline.phases[phase])}`,
            );
            timelineFrom = r.chaos;
            return;
          }
          if (phase === 'import') {
            // ...a file was mid-way (checkpoint strictly between 0 and its row count) and resumed from it.
            expect(k.imports.some((i) => i.rowsCommitted > 0 && i.rowsCommitted < i.totalRows), JSON.stringify(k.imports)).toBe(true);
            expect(r.chaos.logs.importResumedFrom.some((n) => n > 0), 'an import resumed from a non-zero checkpoint').toBe(true);
          }
          // ...and its jobs were re-claimed after their lease expired (attempts > 1) and completed.
          expect(r.chaos.recovery.killedJobsFinal.length).toBeGreaterThan(0);
          expect(r.chaos.recovery.killedJobsFinal.every((j) => j.status === 'done' && j.attempts > 1)).toBe(true);
        });
        if (hit) return;
      }
      throw new Error(`no kill landed during ${phase} in ${ATTEMPTS} attempts:\n${misses.join('\n')}`);
    }, 600_000);
  }
});
