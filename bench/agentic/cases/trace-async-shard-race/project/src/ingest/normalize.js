export function normalizeEvent(raw) {
  return {
    id: String(raw.id),
    group: String(raw.group),
    seq: Number(raw.seq),
    delta: Number(raw.delta),
    tieKey: Number(raw.tieKey ?? 0),
  };
}
