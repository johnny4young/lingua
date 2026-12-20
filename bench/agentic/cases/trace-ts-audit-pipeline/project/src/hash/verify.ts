import { pbkdf2Sync } from 'node:crypto';
import type { AuditBlock } from '../types.ts';

export function computeBlockHash(payload: string, epoch: number): string {
  return pbkdf2Sync(payload, `audit-epoch-${epoch}`, 600_000, 16, 'sha256').toString('hex');
}

export function verifyBlockIntegrity(block: AuditBlock): boolean {
  return computeBlockHash(block.payload, block.epoch) === block.expectedHash;
}
