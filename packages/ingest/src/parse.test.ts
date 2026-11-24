import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseRecords, presets, type ParsedRow, type SourceProfile } from './index.js';

const fx = (name: string) => createReadStream(new URL(`../fixtures/${name}`, import.meta.url));

async function collect(input: Readable, profile: SourceProfile): Promise<ParsedRow[]> {
  const out: ParsedRow[] = [];
  for await (const r of parseRecords(input, profile)) out.push(r);
  return out;
}

describe('parseRecords csv', () => {
  it('handles BOM, CRLF, quoted newline, ; delimiter and trailing empty lines', async () => {
    const rows = await collect(fx('bom-crlf.csv'), presets.csvFr);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.rowNumber)).toEqual([1, 2, 3]);
    const first = rows[0] as Extract<ParsedRow, { record: unknown }>;
    expect(first.record.id).toBe('1'); // no BOM left in the first header name
    expect(first.record.amount).toBe('1 234,56');
    expect(first.record.label).toBe('Line one\r\nline two; semi');
    expect((rows[1] as { record: Record<string, string> }).record.amount).toBe('-10,00');
  });

  it('decodes latin1 files', async () => {
    const profile: SourceProfile = {
      ...presets.csvFr,
      csv: { delimiter: ';', hasHeader: true, encoding: 'latin1' },
    };
    const rows = await collect(fx('latin1.csv'), profile);
    expect((rows[0] as { record: Record<string, string> }).record.label).toBe('Café Müller');
  });

  it('reports a malformed row as an error entry and keeps going', async () => {
    const rows = await collect(fx('bad-row.csv'), presets.csvFr);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ rowNumber: 1, record: { id: '1' } });
    expect(rows[1]).toMatchObject({ rowNumber: 2 });
    expect('error' in rows[1]!).toBe(true);
    expect(rows[2]).toMatchObject({ rowNumber: 3, record: { id: '3' } });
  });

  it('maps headerless columns by 0-based index', async () => {
    const profile: SourceProfile = {
      ...presets.csvUs,
      csv: { delimiter: ',', hasHeader: false, encoding: 'utf-8' },
    };
    const rows = await collect(fx('no-header.csv'), profile);
    expect(rows).toEqual([
      { rowNumber: 1, record: { '0': '7', '1': '10.50', '2': 'USD', '3': '12/31/2025' } },
      { rowNumber: 2, record: { '0': '8', '1': '-3.25', '2': 'USD', '3': '01/02/2026' } },
    ]);
  });

  it('streams 200k lines with flat memory', async () => {
    const total = 200_000;
    async function* gen() {
      yield 'id;amount;currency;date;label\n';
      for (let i = 1; i <= total; i++) {
        yield `${i};${i},00;EUR;31.12.2025;${'x'.repeat(60)}\n`;
      }
    }
    if (global.gc) global.gc();
    const before = process.memoryUsage().rss;
    let n = 0;
    let peak = 0;
    for await (const r of parseRecords(Readable.from(gen()), presets.csvFr)) {
      n++;
      if ('record' in r && r.rowNumber % 10_000 === 0) peak = Math.max(peak, process.memoryUsage().rss);
    }
    expect(n).toBe(total);
    expect(peak - before).toBeLessThan(100 * 1024 * 1024);
  }, 60_000);
});

describe('parseRecords json / ndjson', () => {
  const expected = [
    { rowNumber: 1, record: { id: '1', amount: '12.5', currency: 'EUR', date: '2025-12-31', 'meta.ref': 'INV-1' } },
    { rowNumber: 2, record: { id: '2', amount: '-3', currency: 'EUR', date: '2026-01-01', 'meta.ref': 'INV-2' } },
  ];
  const jsonProfile: SourceProfile = { ...presets.ndjson, format: 'json' };

  it('json array yields stringified, flattened records', async () => {
    expect(await collect(fx('records.json'), jsonProfile)).toEqual(expected);
  });

  it('ndjson yields the same records, skipping blank lines', async () => {
    expect(await collect(fx('records.ndjson'), presets.ndjson)).toEqual(expected);
  });

  it('ndjson bad line yields an error entry and continues', async () => {
    const rows = await collect(fx('bad-line.ndjson'), presets.ndjson);
    expect(rows).toHaveLength(3);
    expect('record' in rows[0]!).toBe(true);
    expect(rows[1]).toMatchObject({ rowNumber: 2 });
    expect('error' in rows[1]!).toBe(true);
    expect(rows[2]).toMatchObject({ rowNumber: 3 });
  });
});
