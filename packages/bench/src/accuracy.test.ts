import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCampaign } from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { evaluateAccuracy, formatAccuracy } from './accuracy.js';
import { runPipeline } from './chaos.js';
import { defaultMix, generateDataset } from './generate.js';
import { TRUTH_HEADER } from './truth.js';

/** Inserts one transaction keyed by its generator id; returns its serial id. */
async function tx(pool: Pool, campaignId: string, externalId: string): Promise<string> {
  const side = externalId.startsWith('L') ? 'ledger' : 'bank';
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, external_id, amount_minor, currency, booked_on, bucket)
     VALUES ($1, $2, $3, 100, 'EUR', '2025-01-01', 0) RETURNING id`,
    [campaignId, side, externalId],
  );
  return rows[0].id;
}

async function match(pool: Pool, campaignId: string, status: string, txIds: string[], active = true): Promise<void> {
  const m = await pool.query(
    `INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1, 1, 1, $2, 'one_to_one') RETURNING id`,
    [campaignId, status],
  );
  for (const id of txIds) {
    await pool.query(
      `INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active)
       SELECT $1, id, campaign_id, side, $3 FROM transactions WHERE id = $2`,
      [m.rows[0].id, id, active],
    );
  }
}

describe('evaluateAccuracy (definitions)', () => {
  it('scores matches against truth units: exact sets, duplicate equivalence, ambiguous/orphan auto, recall', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'acc-unit-'));
      try {
        const truth = join(dir, 'truth.csv');
        await writeFile(
          truth,
          TRUTH_HEADER +
            'L1,B1,exact\n' + // auto, correct
            'L2,B2,exact\n' + // matched with the duplicate copy D: correct (equivalence class)
            'L3,,duplicate\n' +
            'L4|L5,B4,oneToMany\n' + // proposed with only L4: wrong set -> incorrect, unit not found
            'L6|L7,B6,ambiguous\n' + // auto on L6-B6: incorrect + ambiguousAutoMatched
            'L8,,orphanLedger\n' +
            ',B8,orphanBank\n' + // auto L8-B8: incorrect
            'L9,B9,fuzzyLabel\n' + // proposed, correct
            'L10,B10,amountDiff\n', // rejected (inactive): not found
        );
        const { id: c } = await createCampaign(pool, { name: 'acc' });
        const ids: Record<string, string> = {};
        for (const x of ['L1', 'B1', 'L2', 'B2', 'L3', 'L4', 'L5', 'B4', 'L6', 'L7', 'B6', 'L8', 'B8', 'L9', 'B9', 'L10', 'B10']) {
          ids[x] = await tx(pool, c, x);
        }
        await match(pool, c, 'auto', [ids.L1!, ids.B1!]);
        await match(pool, c, 'auto', [ids.L3!, ids.B2!]);
        await match(pool, c, 'proposed', [ids.L4!, ids.B4!]);
        await match(pool, c, 'auto', [ids.L6!, ids.B6!]);
        await match(pool, c, 'auto', [ids.L8!, ids.B8!]);
        await match(pool, c, 'proposed', [ids.L9!, ids.B9!]);
        await match(pool, c, 'rejected', [ids.L10!, ids.B10!], false);

        const acc = await evaluateAccuracy(pool, c, truth);
        expect(acc.autoCount).toBe(4);
        expect(acc.autoPrecision).toBe(0.5); // L1-B1 and L3-B2 correct; L6-B6, L8-B8 not
        expect(acc.proposedCount).toBe(2);
        expect(acc.proposedPrecision).toBe(0.5);
        expect(acc.ambiguousAutoMatched).toBe(1);
        expect(acc.orphanMatched).toBe(2); // L8 and B8 units touched
        // matchable units: L1/B1, L2/B2, L4L5/B4, L9/B9, L10/B10 -> found 3 of 5 (any status), 2 auto
        expect(acc.recall).toBe(0.6);
        expect(acc.autoRecall).toBe(0.4);
        expect(acc.perCategory.exact).toMatchObject({ precision: 1, recall: 1, found: 2, total: 2 });
        expect(acc.perCategory.oneToMany).toMatchObject({ precision: 0, recall: 0, found: 0, total: 1 });
        expect(acc.perCategory.fuzzyLabel).toMatchObject({ precision: 1, recall: 1, autoFound: 0 });
        expect(acc.perCategory.amountDiff).toMatchObject({ precision: 1, recall: 0, found: 0, total: 1, matches: 0 });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }));
});

describe('evaluateAccuracy: an auto match without active items', () => {
  it('is still in the auto denominator, as incorrect', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'acc-inactive-'));
      try {
        const truth = join(dir, 'truth.csv');
        await writeFile(truth, TRUTH_HEADER + 'L1,B1,exact\nL2,B2,exact\n');
        const { id: c } = await createCampaign(pool, { name: 'acc' });
        const ids: Record<string, string> = {};
        for (const x of ['L1', 'B1', 'L2', 'B2']) ids[x] = await tx(pool, c, x);
        await match(pool, c, 'auto', [ids.L1!, ids.B1!]);
        await match(pool, c, 'auto', [ids.L2!, ids.B2!], false);
        const acc = await evaluateAccuracy(pool, c, truth);
        expect(acc.autoCount).toBe(2);
        expect(acc.autoPrecision).toBe(0.5);
        expect(acc.perCategory.exact).toMatchObject({ found: 1, total: 2 });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }));
});

describe('evaluateAccuracy: truth file edge cases (streamed, compact id index)', () => {
  it('accepts ids outside the generator format and same-number ids of different widths', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'acc-ids-'));
      try {
        const truth = join(dir, 'truth.csv');
        // L1 and L01 are distinct ids (same number, other width); 'x-ledger' is not <letters><digits>.
        await writeFile(truth, TRUTH_HEADER + 'L1,B1,exact\nL01,B01,exact\nx-ledger,y-bank,exact\n');
        const { id: c } = await createCampaign(pool, { name: 'acc' });
        const ids: Record<string, string> = {};
        for (const [x, side] of [['L1', 'L'], ['B1', 'B'], ['L01', 'L'], ['B01', 'B'], ['x-ledger', 'L'], ['y-bank', 'B']] as const) {
          const { rows } = await pool.query(
            `INSERT INTO transactions (campaign_id, side, external_id, amount_minor, currency, booked_on, bucket)
             VALUES ($1, $2, $3, 100, 'EUR', '2025-01-01', 0) RETURNING id`,
            [c, side === 'L' ? 'ledger' : 'bank', x],
          );
          ids[x] = rows[0].id;
        }
        await match(pool, c, 'auto', [ids.L1!, ids.B01!]); // crosses two units: incorrect
        await match(pool, c, 'auto', [ids.L01!, ids.B1!]); // idem
        await match(pool, c, 'proposed', [ids['x-ledger']!, ids['y-bank']!]); // correct
        const acc = await evaluateAccuracy(pool, c, truth);
        expect(acc.autoCount).toBe(2);
        expect(acc.autoPrecision).toBe(0);
        expect(acc.proposedPrecision).toBe(1);
        // touching: 2 units per crossing match + 1 = 5
        expect(acc.perCategory.exact).toMatchObject({ found: 1, total: 3, matches: 5, precision: 0.2 });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }));

  it('rejects an id that appears on two truth lines', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'acc-dup-id-'));
      try {
        const truth = join(dir, 'truth.csv');
        await writeFile(truth, TRUTH_HEADER + 'L1,B1,exact\nL1,,orphanLedger\n');
        const { id: c } = await createCampaign(pool, { name: 'acc' });
        await expect(evaluateAccuracy(pool, c, truth)).rejects.toThrow(/truth line 3: id L1 already on another line/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }));
});

// Dataset: generateDataset total = 100 000 rows over BOTH files (not per side), fixed seed.
const SEED = 1;
const TOTAL = 100_000;
// Frozen on the first execution (deterministic dataset: fixed seed), measured value rounded down to
// 3 decimals. Measured: recall 0.98402 (41874 / 42554 units), auto recall 0.81481, fuzzyLabel
// 0.90189 (6251 / 6931), every other matchable category 1. Never lower these to make a run pass.
const RECALL_FLOOR = 0.984;
const AUTO_RECALL_FLOOR = 0.814;
const CATEGORY_RECALL_FLOORS: Record<string, number> = {
  exact: 1,
  amountDiff: 1,
  dateShift: 1,
  fuzzyLabel: 0.901,
  oneToMany: 1,
};
// Non-vacuity: pass 1 (28 765 exact units) + pass 2 (2 909 amountDiff + 3 000 dateShift) give 34 674
// auto matches on this dataset; pass 3 matches are `proposed` with the default rules.
const MIN_AUTO = 34_000;

describe('accuracy on the bench dataset (100k rows total, seed 1)', () => {
  it('auto precision >= 0.99, no ambiguous unit auto-matched, recall >= frozen floors', () =>
    withTestDb(async (pool, url) => {
      const dir = await mkdtemp(join(tmpdir(), 'acc-100k-'));
      try {
        const t0 = performance.now();
        const gen = await generateDataset({ seed: SEED, total: TOTAL, mix: defaultMix }, dir);
        const run = await runPipeline({ dbUrl: url, datasetDir: dir });
        expect(run.runStatus).toBe('completed');
        const acc = await evaluateAccuracy(pool, run.campaignId, gen.truthPath);
        console.log(`ACCURACY 100k seed ${SEED} (${Math.round(performance.now() - t0)} ms, run ${run.wallMs} ms, timeline ${JSON.stringify(run.timeline)})\n${formatAccuracy(acc)}`);

        expect(acc.autoPrecision).toBeGreaterThanOrEqual(0.99);
        expect(acc.ambiguousAutoMatched).toBe(0);
        expect(acc.autoCount).toBeGreaterThanOrEqual(MIN_AUTO);
        expect(acc.recall).toBeGreaterThanOrEqual(RECALL_FLOOR);
        expect(acc.autoRecall).toBeGreaterThanOrEqual(AUTO_RECALL_FLOOR);
        for (const [cat, floor] of Object.entries(CATEGORY_RECALL_FLOORS)) {
          expect(acc.perCategory[cat]!.recall, cat).toBeGreaterThanOrEqual(floor);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }), 600_000);
});
