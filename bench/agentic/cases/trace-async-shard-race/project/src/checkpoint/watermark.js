export async function advanceWatermark(store, candidateSeq) {
  const current = await store.read();
  if (candidateSeq !== current) {
    await store.write(candidateSeq);
  }
  return store.snapshot();
}
