import { z } from 'zod';

const csvDefault = { delimiter: ',', hasHeader: true, encoding: 'utf-8' as const };

export const sourceProfileSchema = z
  .object({
  name: z.string().min(1),
  format: z.enum(['csv', 'json', 'ndjson']),
  csv: z
    .object({
      delimiter: z.string().min(1),
      hasHeader: z.boolean(),
      encoding: z.enum(['utf-8', 'latin1']),
    })
    .optional(),
  columns: z.object({
    externalId: z.string().optional(),
    amount: z.string().min(1),
    currency: z.string().optional(),
    bookedOn: z.string().min(1),
    reference: z.string().optional(),
    counterparty: z.string().optional(),
    label: z.string().optional(),
  }),
  defaultCurrency: z.string().optional(),
  dateFormat: z.enum(['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'DD.MM.YYYY']),
  decimalSeparator: z.enum(['.', ',']),
  thousandSeparator: z.string().optional(),
  signConvention: z.enum(['as-is', 'invert']),
  })
  .transform((p) => (p.format === 'csv' && !p.csv ? { ...p, csv: csvDefault } : p));

export type SourceProfile = z.infer<typeof sourceProfileSchema>;
