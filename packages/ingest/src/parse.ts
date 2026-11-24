import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { parse, type Options } from 'csv-parse';
import streamArray from 'stream-json/streamers/stream-array.js';
import type { SourceProfile } from './profile.js';

export type ParsedRow =
  | { rowNumber: number; record: Record<string, string> }
  | { rowNumber: number; error: string };

/** Flatten nested JSON into dotted string keys; every value is stringified (null/undefined omitted). */
function flatten(value: unknown, prefix: string, out: Record<string, string>): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = String(value);
  }
}

function toRecord(value: unknown): Record<string, string> | string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'record is not a JSON object';
  const out: Record<string, string> = {};
  flatten(value, '', out);
  return out;
}

/**
 * Streams records from `input` without buffering the file.
 *
 * - rowNumber: 1-based record number in the file (CSV header and blank lines/empty CSV lines excluded).
 * - A bad CSV row (e.g. wrong column count) or bad NDJSON line yields `{ rowNumber, error }` and iteration continues.
 * - Unrecoverable errors (unterminated quote, invalid JSON array, input stream error) make the iterator throw,
 *   after all previously parsed rows were yielded.
 */
export async function* parseRecords(input: Readable, profile: SourceProfile): AsyncGenerator<ParsedRow> {
  if (profile.format === 'csv') yield* parseCsv(input, profile);
  else if (profile.format === 'json') yield* parseJson(input);
  else yield* parseNdjson(input);
}

async function* parseCsv(input: Readable, profile: SourceProfile): AsyncGenerator<ParsedRow> {
  const csv = profile.csv ?? { delimiter: ',', hasHeader: true, encoding: 'utf-8' as const };
  let seen = 0; // records seen so far, including skipped ones
  const skipped = new Map<number, string>();
  const options: Options = {
    delimiter: csv.delimiter,
    columns: csv.hasHeader ? true : undefined,
    bom: true,
    encoding: csv.encoding,
    skip_empty_lines: true,
    relax_column_count: false,
    skip_records_with_error: true,
    // csv-parse types on_record as string[] -> string[]; we wrap with the row number (cast is intentional)
    on_record: ((record: unknown) => ({ n: ++seen, record })) as unknown as Options['on_record'],
    on_skip: (err: Error | undefined) => {
      skipped.set(++seen, err?.message ?? 'invalid CSV row');
    },
  };
  const parser = parse(options);
  input.on('error', (e) => parser.destroy(e));
  input.pipe(parser);

  let next = 1; // next row number to emit
  const drainSkipped = function* (upTo: number): Generator<ParsedRow> {
    while (next < upTo) {
      const error = skipped.get(next);
      if (error === undefined) break;
      skipped.delete(next);
      yield { rowNumber: next++, error };
    }
  };

  for await (const item of parser as AsyncIterable<{ n: number; record: unknown }>) {
    yield* drainSkipped(item.n);
    next = item.n + 1;
    const rec: Record<string, string> = {};
    if (Array.isArray(item.record)) item.record.forEach((v, i) => (rec[String(i)] = String(v)));
    else for (const [k, v] of Object.entries(item.record as Record<string, unknown>)) rec[k] = String(v);
    yield { rowNumber: item.n, record: rec };
  }
  yield* drainSkipped(Number.MAX_SAFE_INTEGER);
}

async function* parseJson(input: Readable): AsyncGenerator<ParsedRow> {
  const stream = input.pipe(streamArray.withParserAsStream());
  input.on('error', (e) => stream.destroy(e));
  for await (const item of stream as AsyncIterable<{ key: number; value: unknown }>) {
    const rowNumber = item.key + 1;
    const rec = toRecord(item.value);
    yield typeof rec === 'string' ? { rowNumber, error: rec } : { rowNumber, record: rec };
  }
}

async function* parseNdjson(input: Readable): AsyncGenerator<ParsedRow> {
  input.setEncoding('utf8');
  const rl = createInterface({ input, crlfDelay: Infinity });
  let rowNumber = 0;
  for await (const line of rl) {
    if (line.trim() === '') continue;
    rowNumber++;
    try {
      const rec = toRecord(JSON.parse(line.replace(/^﻿/, '')));
      yield typeof rec === 'string' ? { rowNumber, error: rec } : { rowNumber, record: rec };
    } catch (e) {
      yield { rowNumber, error: `invalid JSON line: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
}
