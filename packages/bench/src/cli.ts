import { parseArgs } from 'node:util';
import { defaultMix, generateDataset } from './generate.js';

/** Total rows (both files) for a size label: 100k, 1m, 10m (rows in total) or 10m-per-side (10M per file). */
export function parseSize(s: string): number {
  const m = /^(\d+(?:\.\d+)?)([km])(-per-side)?$/i.exec(s.trim());
  if (!m) throw new Error(`invalid size "${s}" (expected e.g. 100k, 1m, 10m, 10m-per-side)`);
  const unit = m[2]!.toLowerCase() === 'k' ? 1e3 : 1e6;
  return Math.round(Number(m[1]) * unit * (m[3] ? 2 : 1));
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
