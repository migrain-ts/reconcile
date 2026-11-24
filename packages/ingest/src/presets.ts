import type { SourceProfile } from './profile.js';

const columns = {
  externalId: 'id',
  amount: 'amount',
  currency: 'currency',
  bookedOn: 'date',
  reference: 'reference',
  counterparty: 'counterparty',
  label: 'label',
};

export const presets: { csvFr: SourceProfile; csvUs: SourceProfile; ndjson: SourceProfile } = {
  csvFr: {
    name: 'csv-fr',
    format: 'csv',
    csv: { delimiter: ';', hasHeader: true, encoding: 'utf-8' },
    columns,
    dateFormat: 'DD.MM.YYYY',
    decimalSeparator: ',',
    thousandSeparator: ' ',
    signConvention: 'as-is',
  },
  csvUs: {
    name: 'csv-us',
    format: 'csv',
    csv: { delimiter: ',', hasHeader: true, encoding: 'utf-8' },
    columns,
    dateFormat: 'MM/DD/YYYY',
    decimalSeparator: '.',
    thousandSeparator: ',',
    signConvention: 'as-is',
  },
  ndjson: {
    name: 'ndjson',
    format: 'ndjson',
    columns,
    dateFormat: 'YYYY-MM-DD',
    decimalSeparator: '.',
    signConvention: 'as-is',
  },
};
