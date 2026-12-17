import type pg from 'pg';
import { transfersByTx } from '@sorobanpulse/evidence-core';
import { matchOne, type MismatchReason } from './match.ts';

export interface ManifestRow {
  id: string;
  endpoint: string;
  network: string;
  asset: string;
  payTo: string;
  payer: string;
  amount: bigint;
  txHash: string | null;
  error: string | null;
}
export type ManifestStatus = 'MATCHED' | 'MISMATCH' | 'MISSING';
export interface ManifestResult extends ManifestRow {
  status: ManifestStatus;
  reasons: MismatchReason[];
  transferEventId: string | null;
  ledgerClosedAt: Date | null;
  stellarExpert: string | null;
}
export interface ManifestReport {
  results: ManifestResult[];
  summary: { rows: number; matched: number; mismatch: number; missing: number; allMatched: boolean };
}

export const explorerTx = (txHash: string) => `https://stellar.expert/explorer/testnet/tx/${txHash}`;

async function checkRow(db: pg.Pool, row: ManifestRow, network: string): Promise<ManifestResult> {
  const missing = { ...row, status: 'MISSING' as const, reasons: [], transferEventId: null, ledgerClosedAt: null, stellarExpert: null };
  if (!row.txHash) return missing;
  const m = matchOne({ ...row, txHash: row.txHash }, await transfersByTx(db, row.txHash), network);
  const status = m.status === 'UNCONFIRMED' ? 'MISSING' : m.status;
  return { ...row, status, reasons: m.reasons, transferEventId: m.transferEventId, ledgerClosedAt: m.settledAt, stellarExpert: explorerTx(row.txHash) };
}

// ponytail: one query per row, fine for the 50-row manifest; batch with tx_hash = any($1) for thousands
export async function reconcileManifest(db: pg.Pool, rows: ManifestRow[], network = 'stellar:testnet'): Promise<ManifestReport> {
  const results: ManifestResult[] = [];
  for (const row of rows) results.push(await checkRow(db, row, network));
  const count = (s: ManifestStatus) => results.filter(r => r.status === s).length;
  const matched = count('MATCHED');
  return { results, summary: { rows: rows.length, matched, mismatch: count('MISMATCH'), missing: count('MISSING'), allMatched: rows.length > 0 && matched === rows.length } };
}
