import type { AnomalyReport, AuditBlock } from '../types.ts';
import { verifyBlockIntegrity } from '../hash/verify.ts';
import { detectAnomalies } from '../scoring/anomaly.ts';

export function runAudit(blocks: AuditBlock[]): AnomalyReport {
  const invalidHashes: string[] = [];
  for (const block of blocks) {
    if (!verifyBlockIntegrity(block)) invalidHashes.push(block.id);
  }
  const flaggedIds = detectAnomalies(blocks);
  return {
    verifiedBlocks: blocks.length,
    invalidHashes,
    flaggedIds,
  };
}
