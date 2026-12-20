export function aggregateGroups(rows) {
  const totals = {};
  const order = [];
  for (const row of rows) {
    if (!(row.group in totals)) {
      totals[row.group] = 0;
      order.push(row.group);
    }
    totals[row.group] += row.delta;
  }
  return { totals, firstSeenOrder: order };
}
