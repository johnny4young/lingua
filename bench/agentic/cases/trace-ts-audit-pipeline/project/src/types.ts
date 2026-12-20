export interface AuditBlock {
  id: string;
  epoch: number;
  payload: string;
  latencyMs: number;
  expectedHash: string;
}

export interface AnomalyReport {
  verifiedBlocks: number;
  invalidHashes: string[];
  flaggedIds: string[];
}
