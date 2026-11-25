import type { JobKind } from '@reconcile/db';
import { runFinalize } from '../passes/finalize.js';
import { runPass1 } from '../passes/pass1.js';
import { runPass2 } from '../passes/pass2.js';
import { runPass3 } from '../passes/pass3.js';
import type { Handler } from '../runtime.js';
import { importHandler } from './import.js';

/**
 * Handler registry; later tasks register their job kinds here. Pass handlers count the
 * transactions they resolve (reconcile_pass_rows_resolved_total) once their transaction committed:
 * 2 per 1:1 match, N+1 per group, 1 per orphan flagged by finalize.
 */
export const handlers: Partial<Record<JobKind, Handler>> = {
  import: importHandler,
  pass1: async (ctx, job) => {
    const { matched } = await runPass1(ctx, job);
    ctx.metrics?.passRowsResolved.inc({ pass: 'pass1' }, 2 * matched);
  },
  pass2: async (ctx, job) => {
    const { matched } = await runPass2(ctx, job);
    ctx.metrics?.passRowsResolved.inc({ pass: 'pass2' }, 2 * matched);
  },
  pass3: async (ctx, job) => {
    const { rows } = await runPass3(ctx, job);
    ctx.metrics?.passRowsResolved.inc({ pass: 'pass3' }, rows);
  },
  finalize: async (ctx, job) => {
    const { orphans } = await runFinalize(ctx, job);
    ctx.metrics?.passRowsResolved.inc({ pass: 'finalize' }, orphans);
  },
};
