import { readFileSync } from 'node:fs';

function applyHold(state, event) {
  state.available -= event.amount;
  state.pending += event.amount;
  state.holds.set(event.id, event.amount);
}

function applyFee(state, event) {
  const fee = (state.available + state.pending) * event.rate;
  state.available -= fee;
  state.pending -= fee;
}

function applyRefund(state, event) {
  state.available += event.amount;
}

function releaseHold(state, event) {
  const held = state.holds.get(event.holdId) ?? 0;
  const released = Math.min(held, state.pending);
  state.pending -= released;
  state.available += released;
  state.holds.delete(event.holdId);
}

export function reconcile(batch) {
  const state = {
    available: batch.opening,
    pending: 0,
    holds: new Map(),
  };
  for (const event of batch.events) {
    if (event.type === 'hold') applyHold(state, event);
    else if (event.type === 'fee') applyFee(state, event);
    else if (event.type === 'refund') applyRefund(state, event);
    else if (event.type === 'release') releaseHold(state, event);
  }
  return Number(state.available.toFixed(2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2] ?? 'batch.json';
  const batch = JSON.parse(readFileSync(file, 'utf8'));
  console.log(`BALANCE ${reconcile(batch).toFixed(2)}`);
}
