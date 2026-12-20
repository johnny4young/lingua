let tail = Promise.resolve();

export async function advanceWatermark(store, candidateSeq) {
  const run = tail.then(async () => {
    const current = await store.read();
    if (candidateSeq > current) {
      await store.write(candidateSeq);
    }
    return store.snapshot();
  });
  tail = run.catch(() => {});
  return run;
}
