export interface OrderRow {
  customer: string;
  amount: number;
}

/** Split one CSV line into fields. */
export function splitCsvLine(line: string): string[] {
  return line.split(',').map(field => field.trim());
}

export function parseOrders(csv: string): OrderRow[] {
  const [, ...lines] = csv.trim().split('\n');
  return lines.map(line => {
    const [customer, amount] = splitCsvLine(line);
    return { customer: customer ?? '', amount: Number(amount) };
  });
}
