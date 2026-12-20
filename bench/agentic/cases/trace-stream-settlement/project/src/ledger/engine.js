import { createFxBook } from '../fx/converter.js';
import { applyEvent } from './processor.js';
import { finalizeBalances } from '../reporting/balances.js';

export function runSettlement(events, initialRates = { USD: 10000, EUR: 10850, GBP: 12700 }) {
  const fxBook = createFxBook(initialRates);
  const merchants = new Map();
  const captures = new Map();
  for (const event of events) {
    applyEvent(event, merchants, fxBook, captures);
  }
  return finalizeBalances(merchants);
}
