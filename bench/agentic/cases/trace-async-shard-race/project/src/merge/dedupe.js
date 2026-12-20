export function dedupeById(rows) {
  const seen = new Map();
  for (const row of rows) {
    const prev = seen.get(row.id);
    if (!prev || row.tieKey > prev.tieKey || (row.tieKey === prev.tieKey && row.seq >= prev.seq)) {
      seen.set(row.id, row);
    }
  }
  return [...seen.values()];
}
