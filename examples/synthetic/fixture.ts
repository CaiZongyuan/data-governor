export const sample = {
  rows: [[1, 'a'], [2, null], [3, 'c']],
  transform: 'SELECT * FROM data WHERE label IS NOT NULL',
  query: 'SELECT label FROM data ORDER BY id',
  contract: [{ id: 'label-present', kind: 'not-null', column: 'label', severity: 'error' }],
} as const;
