import { parseArgs } from 'node:util';
import { defaultMix, generateDataset } from './generate.js';

const SIZES: Record<string, number> = {
  '100k': 100_000,
  '1m': 1_000_000,
  '10m': 10_000_000,
  // approximate: the default mix yields ledger ~10.8M and bank ~10.2M rows, so both sides have >= 10M
  '10m-per-side': 21_000_000,
};

/** Total rows (both files) for a known size label. */
export function parseSize(s: string): number {
  const v = SIZES[s.trim().toLowerCase()];
  if (v === undefined) throw new Error(`invalid size "${s}" (expected one of ${Object.keys(SIZES).join(', ')})`);
  return v;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      size: { type: 'string', default: '100k' },
      seed: { type: 'string', default: '1' },
      out: { type: 'string' },
    },
  });
  const size = values.size!;
  const total = parseSize(size);
  if (!/^\d+$/.test(values.seed!) || Number(values.seed) > 0xffffffff) {
    throw new Error(`invalid seed "${values.seed}" (expected an integer between 0 and 4294967295)`);
  }
  const out = values.out ?? `./.bench-data/${size}`;
  const t0 = performance.now();
  const r = await generateDataset({ seed: Number(values.seed), total, mix: defaultMix }, out);
  const secs = (performance.now() - t0) / 1000;
  console.log(
    JSON.stringify({ out, ledgerRows: r.ledgerRows, bankRows: r.bankRows, counts: r.counts, seconds: +secs.toFixed(1), rowsPerSec: Math.round(total / secs) }),
  );
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
