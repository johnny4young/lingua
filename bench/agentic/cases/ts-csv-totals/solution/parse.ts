export interface OrderRow {
  customer: string;
  amount: number;
}

/** Split one CSV line into fields, honouring double-quoted fields and "" escapes. */
export function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseOrders(csv: string): OrderRow[] {
  const [, ...lines] = csv.trim().split('\n');
  return lines.map(line => {
    const [customer, amount] = splitCsvLine(line);
    return { customer: customer ?? '', amount: Number(amount) };
  });
}
