const { readFileSync } = require('node:fs');

const tsv = process.argv.includes('--tsv');
const currencyArg = process.argv.find(arg => arg.startsWith('--currency='));
const currency = currencyArg ? currencyArg.slice('--currency='.length) : 'USD';
const lines = readFileSync(0, 'utf8').split(/\r?\n/);

let total = 0;
let skipped = 0;
for (let i = 1; i < lines.length; i += 1) {
  const line = lines[i].trim();
  if (!line) {
    if (i < lines.length - 1) skipped += 1;
    continue;
  }
  const [item, rawAmount] = line.split(',');
  const amount = Number(rawAmount);
  total += amount;
  console.log(tsv ? `${item}\t${amount.toFixed(2)}` : `${item},${amount.toFixed(2)}`);
}

console.log(`SUMMARY ${currency} ${total.toFixed(2)}`);
if (skipped > 0) {
  console.error(`WARN skipped ${skipped} blank row${skipped === 1 ? '' : 's'}`);
}
