export function diffReports(actual, expected) {
  const diffs = [];
  if (actual.watermark !== expected.watermark) diffs.push(`watermark: ${actual.watermark} !== ${expected.watermark}`);
  if (actual.count !== expected.count) diffs.push(`count: ${actual.count} !== ${expected.count}`);
  if (JSON.stringify(actual.firstSeenOrder) !== JSON.stringify(expected.firstSeenOrder)) {
    diffs.push(`order: ${actual.firstSeenOrder.join(',')} !== ${expected.firstSeenOrder.join(',')}`);
  }
  for (const g of Object.keys(expected.totals).sort()) {
    if (actual.totals[g] !== expected.totals[g]) diffs.push(`group ${g}: ${actual.totals[g]} !== ${expected.totals[g]}`);
  }
  return diffs;
}
