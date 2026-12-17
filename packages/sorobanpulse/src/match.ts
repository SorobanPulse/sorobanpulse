import type pg from 'pg';
import { transfersByTx, type Transfer } from '@sorobanpulse/evidence-core';

export type MatchStatus = 'MATCHED' | 'MISMATCH' | 'UNCONFIRMED';
export type MismatchReason = 'network' | 'asset' | 'pay_to' | 'payer' | 'amount';

export interface SettledEvent {
  id: string;
  network: string;
  asset: string;
  payTo: string;
  amount: bigint;
  payer: string | null;
  txHash: string;
}

export interface MatchResult {
  merchantEventId: string;
  txHash: string;
  status: MatchStatus;
  reasons: MismatchReason[];
  transferEventId: string | null;
  settledAt: Date | null;
}

export function differences(e: Pick<SettledEvent, "asset" | "payTo" | "payer" | "amount">, t: Transfer): MismatchReason[] {
  const out: MismatchReason[] = [];
  if (t.contractId !== e.asset) out.push('asset');
  if (t.to !== e.payTo) out.push('pay_to');
  if (e.payer !== null && t.from !== e.payer) out.push('payer');
  if (t.amount !== e.amount) out.push('amount');
  return out;
}

export function matchOne(e: SettledEvent, transfers: Transfer[], network: string): MatchResult {
  const base = { merchantEventId: e.id, txHash: e.txHash, transferEventId: null, settledAt: null };
  if (e.network !== network) return { ...base, status: 'MISMATCH', reasons: ['network'] };
  const candidates = transfers
    .filter(t => t.kind === 'transfer' && t.txHash === e.txHash)
    .sort((a, b) => a.eventId.localeCompare(b.eventId))
    .map(t => ({ t, diff: differences(e, t) }));
  if (candidates.length === 0) return { ...base, status: 'UNCONFIRMED', reasons: [] };
  const best = candidates.reduce((a, b) => (b.diff.length < a.diff.length ? b : a));
  if (best.diff.length === 0) return { ...base, status: 'MATCHED', reasons: [], transferEventId: best.t.eventId, settledAt: best.t.closedAt };
  return { ...base, status: 'MISMATCH', reasons: best.diff, transferEventId: best.t.eventId };
}

export async function matchSettlements(db: pg.Pool, merchantId: string, network: string): Promise<MatchResult[]> {
  const { rows } = await db.query(`select id, network, asset, pay_to, amount, payer, tx_hash from merchant_events
    where merchant_id = $1 and kind = 'settled' order by id`, [merchantId]);
  const out: MatchResult[] = [];
  for (const r of rows) {
    const e: SettledEvent = { id: r.id, network: r.network, asset: r.asset, payTo: r.pay_to, amount: BigInt(r.amount), payer: r.payer, txHash: r.tx_hash };
    out.push(matchOne(e, await transfersByTx(db, e.txHash), network));
  }
  return out;
}
