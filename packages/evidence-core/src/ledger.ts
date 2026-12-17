import type pg from 'pg';
import type { Queryable } from './db.ts';
import type { RawEvent } from './rpc-types.ts';
import type { Transfer, TransferKind, MemoType } from './transfer.ts';

export interface Checkpoint { stream: string; lastLedger: number; cursor: string | null }
export interface Issue { eventId: string; ledger: number; txHash: string; reason: string; raw: RawEvent }
export interface Page { transfers: Transfer[]; issues: Issue[]; checkpoint: Checkpoint }
export type GapReason = 'RETENTION_EXCEEDED' | 'RPC_RANGE_REJECTED';
export interface Gap { stream: string; fromLedger: number; toLedger: number; reason: GapReason }

const INSERT_TRANSFER = `insert into transfers (event_id, ledger, closed_at, tx_hash, op_index, contract_id, kind, asset, from_addr, to_addr,
  amount, to_muxed_id, memo_type, memo, fee_payer, fee_charged, auth_nonce)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) on conflict (event_id) do nothing`;

export async function loadCheckpoint(c: Queryable, stream: string): Promise<Checkpoint | null> {
  const { rows } = await c.query('select last_ledger, cursor from checkpoints where stream = $1', [stream]);
  if (!rows[0]) return null;
  return { stream, lastLedger: rows[0].last_ledger, cursor: rows[0].cursor };
}

async function insertTransfer(c: pg.PoolClient, t: Transfer): Promise<number> {
  const r = await c.query(INSERT_TRANSFER, [t.eventId, t.ledger, t.closedAt, t.txHash, t.opIndex, t.contractId, t.kind, t.asset,
    t.from, t.to, t.amount.toString(), t.toMuxedId, t.memoType, t.memo, t.feePayer, t.feeCharged.toString(), t.authNonce]);
  return r.rowCount ?? 0;
}

export async function writePage(c: pg.PoolClient, page: Page): Promise<{ inserted: number; duplicates: number }> {
  let inserted = 0;
  for (const t of page.transfers) inserted += await insertTransfer(c, t);
  for (const i of page.issues) {
    await c.query(`insert into ingest_issues (event_id, ledger, tx_hash, reason, raw) values ($1, $2, $3, $4, $5)
      on conflict (event_id) do nothing`, [i.eventId, i.ledger, i.txHash, i.reason, JSON.stringify(i.raw)]);
  }
  const { stream, lastLedger, cursor } = page.checkpoint;
  await c.query(`insert into checkpoints (stream, last_ledger, cursor) values ($1, $2, $3)
    on conflict (stream) do update set last_ledger = greatest(checkpoints.last_ledger, excluded.last_ledger), cursor = excluded.cursor, updated_at = now()`,
    [stream, lastLedger, cursor]);
  return { inserted, duplicates: page.transfers.length - inserted };
}

export async function recordGap(c: Queryable, g: Gap): Promise<void> {
  await c.query(`insert into ledger_gaps (stream, from_ledger, to_ledger, reason) values ($1, $2, $3, $4) on conflict do nothing`,
    [g.stream, g.fromLedger, g.toLedger, g.reason]);
}

export function rowToTransfer(r: Record<string, any>): Transfer {
  return {
    eventId: r.event_id, ledger: r.ledger, closedAt: r.closed_at, txHash: r.tx_hash, opIndex: r.op_index, contractId: r.contract_id,
    kind: r.kind as TransferKind, asset: r.asset, from: r.from_addr, to: r.to_addr, amount: BigInt(r.amount), toMuxedId: r.to_muxed_id,
    memoType: r.memo_type as MemoType, memo: r.memo, feePayer: r.fee_payer, feeCharged: BigInt(r.fee_charged), authNonce: r.auth_nonce,
  };
}

export async function transfersByTx(c: Queryable, txHash: string): Promise<Transfer[]> {
  const { rows } = await c.query('select * from transfers where tx_hash = $1 order by event_id', [txHash]);
  return rows.map(rowToTransfer);
}
