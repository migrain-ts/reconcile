import type { JobKind } from '@reconcile/db';
import type { Handler } from '../runtime.js';
import { importHandler } from './import.js';

/** Handler registry; later tasks register their job kinds here. */
export const handlers: Partial<Record<JobKind, Handler>> = {
  import: importHandler,
};
