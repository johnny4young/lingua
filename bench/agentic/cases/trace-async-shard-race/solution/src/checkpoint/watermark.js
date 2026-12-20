const tails = new WeakMap();

export async function advanceWatermark(store, candidateSeq) {
  const prev = tails.get(store) ?? Promise.resolve();
  const run = prev.then(async () => {
    const current = await store.read();
    if (candidateSeq > current) {
      await store.write(candidateSeq);
    }
    return store.snapshot();
  });
  tails.set(store, run.catch(() => {}));
  return run;
}
