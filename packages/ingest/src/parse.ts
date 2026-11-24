import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { parse, type Options } from 'csv-parse';
import streamArray from 'stream-json/streamers/stream-array.js';
import type { SourceProfile } from './profile.js';

export type ParsedRow =
  | { rowNumber: number; record: Record<string, string> }
  | { rowNumber: number; error: string; raw?: string };

const RAW_MAX = 2000;
/** Truncates without leaving a lone high surrogate at the end. */
const clip = (s: string) => {
  if (s.length <= RAW_MAX) return s;
  const last = s.charCodeAt(RAW_MAX - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? RAW_MAX - 1 : RAW_MAX);
};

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
 * - A bad CSV row (wrong column count) or bad NDJSON line yields `{ rowNumber, error, raw }` (raw = original line,
 *   truncated to 2000 chars) and iteration continues. JSON-array element errors carry no raw.
 * - Unrecoverable errors (unterminated quote, invalid JSON array, input stream error) make the iterator throw,
 *   after all previously parsed rows were yielded.
 * - `input` is always destroyed when iteration ends (completion, early exit or error).
 */
export async function* parseRecords(input: Readable, profile: SourceProfile): AsyncGenerator<ParsedRow> {
  try {
    if (profile.format === 'csv') yield* parseCsv(input, profile);
    else if (profile.format === 'json') yield* parseJson(input);
    else yield* parseNdjson(input);
  } finally {
    input.destroy();
  }
}

async function* parseCsv(input: Readable, profile: SourceProfile): AsyncGenerator<ParsedRow> {
  const csv = profile.csv ?? { delimiter: ',', hasHeader: true, encoding: 'utf-8' as const };
  // Column-count checking is done here (not by csv-parse) so bad rows flow through the stream with
  // normal backpressure instead of being buffered on the side.
  const options: Options = {
    delimiter: csv.delimiter,
    bom: true,
    encoding: csv.encoding,
    skip_empty_lines: true,
    relax_column_count: true,
    raw: true,
  };
  const parser = parse(options);
  input.on('error', (e) => parser.destroy(e));
  input.pipe(parser);
  try {
    let header: string[] | null = null;
    let expected = -1;
    let rowNumber = 0;
    for await (const item of parser as AsyncIterable<{ raw: string; record: string[] }>) {
      if (csv.hasHeader && header === null) {
        header = item.record;
        expected = header.length;
        continue;
      }
      rowNumber++;
      if (expected < 0) expected = item.record.length;
      if (item.record.length !== expected) {
        yield {
          rowNumber,
          error: `expected ${expected} columns, got ${item.record.length}`,
          raw: clip(item.raw.replace(/\r?\n$/, '')),
        };
        continue;
      }
      const rec: Record<string, string> = {};
      item.record.forEach((v, i) => (rec[header ? (header[i] as string) : String(i)] = v));
      yield { rowNumber, record: rec };
    }
  } finally {
    parser.destroy();
  }
}

async function* parseJson(input: Readable): AsyncGenerator<ParsedRow> {
  const stream = input.pipe(streamArray.withParserAsStream());
  input.on('error', (e) => stream.destroy(e));
  try {
    for await (const item of stream as AsyncIterable<{ key: number; value: unknown }>) {
      const rowNumber = item.key + 1;
      const rec = toRecord(item.value);
      yield typeof rec === 'string' ? { rowNumber, error: rec } : { rowNumber, record: rec };
    }
  } finally {
    stream.destroy();
  }
}

async function* parseNdjson(input: Readable): AsyncGenerator<ParsedRow> {
  input.setEncoding('utf8');
  const rl = createInterface({ input, crlfDelay: Infinity });
  let rowNumber = 0;
  try {
    for await (const line of rl) {
      if (line.trim() === '') continue;
      rowNumber++;
      try {
        const rec = toRecord(JSON.parse(line.replace(/^﻿/, '')));
        yield typeof rec === 'string'
          ? { rowNumber, error: rec, raw: clip(line) }
          : { rowNumber, record: rec };
      } catch (e) {
        yield {
          rowNumber,
          error: `invalid JSON line: ${e instanceof Error ? e.message : String(e)}`,
          raw: clip(line),
        };
      }
    }
  } finally {
    rl.close();
  }
}

