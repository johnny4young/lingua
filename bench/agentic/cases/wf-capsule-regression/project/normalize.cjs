const { readFileSync } = require('node:fs');

const tsv = process.argv.includes('--tsv');
const lines = readFileSync(0, 'utf8').split(/\r?\n/);

let total = 0;
for (let i = 1; i < lines.length; i += 1) {
  const line = lines[i].trim();
  if (!line) continue;
  const [item, rawAmount] = line.split(',');
  const amount = Number(rawAmount);
  if (amount < 0) continue;
  total += amount;
  console.log(tsv ? `${item}\t${amount.toFixed(2)}` : `${item},${amount.toFixed(2)}`);
}

console.log(`TOTAL=USD ${total.toFixed(2)}`);
