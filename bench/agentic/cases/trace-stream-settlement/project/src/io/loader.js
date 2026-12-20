import { readFileSync } from 'node:fs';

export function readNdjson(filePath) {
  const text = readFileSync(filePath, 'utf8');
  const rows = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(JSON.parse(trimmed));
  }
  return rows;
}
