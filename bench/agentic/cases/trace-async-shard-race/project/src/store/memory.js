export function createMemoryCheckpoint(initialSeq = 0) {
  let value = initialSeq;
  return {
    async read() {
      await new Promise(resolve => setTimeout(resolve, 2));
      return value;
    },
    async write(next) {
      await new Promise(resolve => setTimeout(resolve, 2));
      value = next;
    },
    snapshot() {
      return value;
    },
  };
}
