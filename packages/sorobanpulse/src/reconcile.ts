import type pg from 'pg';
import { loadCheckpoint, rowToTransfer, type Transfer } from '@sorobanpulse/evidence-core';
import type { MerchantEventKind } from './capture.ts';
import { differences, type MismatchReason } from './match.ts';

export const STATUSES = ['PAID_DELIVERED', 'PAID_BUT_REJECTED', 'UNCONFIRMED', 'SETTLEMENT_UNRESOLVED', 'MISMATCH', 'DUPLICATE_PAYMENT', 'NOT_PAID'] as const;
export type RequestStatus = typeof STATUSES[number];
export const QUEUE_STATUSES: ReadonlySet<RequestStatus> = new Set(['PAID_BUT_REJECTED', 'UNCONFIRMED', 'SETTLEMENT_UNRESOLVED', 'MISMATCH', 'DUPLICATE_PAYMENT']);
export type ResolveAction = 'refund' | 'deliver' | 'write_off';

export interface Resolution { action: ResolveAction; status: RequestStatus; note: string | null; resolvedAt: Date }

export interface RequestItem {
  key: string;
  status: RequestStatus;
  reasons: MismatchReason[];
  endpoint: string | null;
  payer: string | null;
  facilitator: string | null;
  paymentId: string | null;
  network: string | null;
  asset: string | null;
  payTo: string | null;
  amount: bigint | null;
  attempts: number;
  txHashes: string[];
  transfers: Transfer[];
  feeSponsor: string | null;
  settledAt: Date | null;
  sourceErrors: string[];
  resolution: Resolution | null;
}

type Sum = { count: number; onChainAmount: string; requestedAmount: string };
export interface Totals {
  requests: number;
  unpaidRequests: number;
  byStatus: Record<RequestStatus, Sum>;
  receipts: { count: number; amount: string };
  queue: { open: number; resolved: number };
}

export interface ReconcileOptions { network: string; stream: string }
export interface Reconciliation { items: RequestItem[]; queue: RequestItem[]; totals: Totals; lastLedger: number | null }

interface EventRow {
  id: string; kind: MerchantEventKind; endpoint: string | null; facilitator: string | null; network: string | null; asset: string | null;
  payTo: string | null; amount: bigint | null; payer: string | null; paymentId: string | null; authNonce: string | null;
  authExpirationLedger: number | null; txHash: string | null; httpStatus: number | null; reason: string | null; message: string | null;
}

const toEvent = (r: Record<string, any>): EventRow => ({
  id: r.id, kind: r.kind, endpoint: r.endpoint, facilitator: r.facilitator, network: r.network, asset: r.asset, payTo: r.pay_to,
  amount: r.amount === null ? null : BigInt(r.amount), payer: r.payer, paymentId: r.payment_id, authNonce: r.auth_nonce,
  authExpirationLedger: r.auth_expiration_ledger, txHash: r.tx_hash, httpStatus: r.http_status, reason: r.reason, message: r.message,
});

const authKey = (payer: string | null, nonce: string | null) => (payer && nonce ? `${payer}:${nonce}` : null);
const isUnpaidRequest = (e: EventRow) => e.kind === 'request' && !e.paymentId && !e.authNonce;

function keyOf(e: EventRow): string {
  if (e.paymentId) return `pid:${e.paymentId}:${e.payer ?? ''}`;
  const auth = authKey(e.payer, e.authNonce);
  if (auth) return `auth:${auth}`;
  if (e.txHash) return `tx:${e.txHash}`;
  return `evt:${e.id}`;
}

function sourceError(e: EventRow): string | null {
  if (e.kind === 'canceled') return [e.reason ?? 'canceled', e.httpStatus ? ` (HTTP ${e.httpStatus})` : '', e.message ? `: ${e.message}` : ''].join('');
  if (e.kind !== 'verify_failed' && e.kind !== 'settle_failed') return null;
  return [e.reason, e.message].filter(Boolean).join(': ') || e.kind;
}

type Lookup = (e: EventRow) => Transfer[];
type Verdict = { status: RequestStatus; reasons: MismatchReason[]; transfers: Transfer[] };

function classify(events: EventRow[], lookup: Lookup, lastLedger: number | null, network: string): Verdict {
  const req = events.find(e => e.amount !== null);
  if (req && req.network !== network) return { status: 'MISMATCH', reasons: ['network'], transfers: [] };
  const has = (k: MerchantEventKind) => events.some(e => e.kind === k);
  const seen = new Map(events.flatMap(lookup).filter(t => t.kind === 'transfer').map(t => [t.eventId, t]));
  const scored = [...seen.values()].sort((a, b) => a.eventId.localeCompare(b.eventId))
    .map(t => ({ t, diff: req ? differences({ asset: req.asset!, payTo: req.payTo!, payer: req.payer, amount: req.amount! }, t) : ['asset' as const] }));
  const confirmed = scored.filter(s => s.diff.length === 0).map(s => s.t);
  if (confirmed.length > 1) return { status: 'DUPLICATE_PAYMENT', reasons: [], transfers: confirmed };
  if (confirmed.length === 1) return { status: has('settled') && !has('canceled') ? 'PAID_DELIVERED' : 'PAID_BUT_REJECTED', reasons: [], transfers: confirmed };
  if (scored.length) return { status: 'MISMATCH', reasons: scored.reduce((a, b) => (b.diff.length < a.diff.length ? b : a)).diff, transfers: [] };
  if (has('settled')) return { status: 'UNCONFIRMED', reasons: [], transfers: [] };
  if (!has('settle_failed')) return { status: 'NOT_PAID', reasons: [], transfers: [] };
  const expirations = events.map(e => e.authExpirationLedger).filter((x): x is number => x !== null);
  const expired = expirations.length > 0 && lastLedger !== null && lastLedger >= Math.max(...expirations);
  return { status: expired ? 'NOT_PAID' : 'SETTLEMENT_UNRESOLVED', reasons: [], transfers: [] };
}

function item(key: string, events: EventRow[], v: Verdict, resolution: Resolution | null): RequestItem {
  const first = <K extends keyof EventRow>(k: K) => events.find(e => e[k] !== null)?.[k] ?? null;
  const req = events.find(e => e.amount !== null);
  return {
    key, ...v, resolution,
    endpoint: first('endpoint'), payer: first('payer'), facilitator: first('facilitator'), paymentId: first('paymentId'),
    network: req?.network ?? null, asset: req?.asset ?? null, payTo: req?.payTo ?? null, amount: req?.amount ?? null,
    attempts: events.filter(e => e.kind === 'request').length,
    txHashes: [...new Set(events.map(e => e.txHash).filter((x): x is string => x !== null))],
    feeSponsor: v.transfers[0]?.feePayer ?? null,
    settledAt: v.transfers[0]?.closedAt ?? null,
    sourceErrors: [...new Set(events.map(sourceError).filter((x): x is string => x !== null))],
  };
}

async function loadTransfers(db: pg.Pool, events: EventRow[]): Promise<Lookup> {
  const hashes = [...new Set(events.map(e => e.txHash).filter(Boolean))];
  const auths = events.filter(e => authKey(e.payer, e.authNonce));
  const { rows } = await db.query(`select * from transfers where tx_hash = any($1::text[])
    union select t.* from transfers t join unnest($2::text[], $3::text[]) as a(addr, nonce) on t.from_addr = a.addr and t.auth_nonce = a.nonce`,
    [hashes, auths.map(e => e.payer), auths.map(e => e.authNonce)]);
  const byTx = new Map<string, Transfer[]>();
  const byAuth = new Map<string, Transfer[]>();
  const add = (m: Map<string, Transfer[]>, k: string | null, t: Transfer) => { if (k) m.set(k, [...(m.get(k) ?? []), t]); };
  for (const t of rows.map(rowToTransfer)) {
    add(byTx, t.txHash, t);
    add(byAuth, authKey(t.from, t.authNonce), t);
  }
  return e => [...(e.txHash ? byTx.get(e.txHash) ?? [] : []), ...byAuth.get(authKey(e.payer, e.authNonce) ?? '') ?? []];
}

function totalsOf(items: RequestItem[], unpaidRequests: number): Totals {
  const byStatus = Object.fromEntries(STATUSES.map(s => [s, { count: 0, onChain: 0n, requested: 0n }])) as Record<RequestStatus, { count: number; onChain: bigint; requested: bigint }>;
  for (const i of items) {
    const s = byStatus[i.status];
    s.count++;
    s.onChain += i.transfers.reduce((a, t) => a + t.amount, 0n);
    s.requested += i.amount ?? 0n;
  }
  const queued = items.filter(i => QUEUE_STATUSES.has(i.status));
  return {
    requests: items.length,
    unpaidRequests,
    byStatus: Object.fromEntries(STATUSES.map(s => [s, { count: byStatus[s].count, onChainAmount: String(byStatus[s].onChain), requestedAmount: String(byStatus[s].requested) }])) as Record<RequestStatus, Sum>,
    receipts: { count: byStatus.PAID_DELIVERED.count, amount: String(byStatus.PAID_DELIVERED.onChain) },
    queue: { open: queued.filter(i => !i.resolution).length, resolved: queued.filter(i => i.resolution).length },
  };
}

export async function reconcile(db: pg.Pool, merchantId: string, o: ReconcileOptions): Promise<Reconciliation> {
  const events = (await db.query('select * from merchant_events where merchant_id = $1 order by id', [merchantId])).rows.map(toEvent);
  const lookup = await loadTransfers(db, events);
  const lastLedger = (await loadCheckpoint(db, o.stream))?.lastLedger ?? null;
  const resolutions = new Map((await db.query('select * from resolutions where merchant_id = $1', [merchantId])).rows
    .map(r => [r.request_key, { action: r.action, status: r.status, note: r.note, resolvedAt: r.resolved_at } as Resolution]));
  const groups = new Map<string, EventRow[]>();
  for (const e of events) {
    if (isUnpaidRequest(e) || e.kind === 'quoted') continue;
    const k = keyOf(e);
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const items = [...groups].map(([k, evs]) => item(k, evs, classify(evs, lookup, lastLedger, o.network), resolutions.get(k) ?? null));
  return {
    items,
    queue: items.filter(i => QUEUE_STATUSES.has(i.status) && !i.resolution),
    totals: totalsOf(items, events.filter(isUnpaidRequest).length),
    lastLedger,
  };
}

export const RESOLVE_ACTIONS: readonly ResolveAction[] = ['refund', 'deliver', 'write_off'];
export type ResolveResult = 'resolved' | 'invalid_action' | 'not_found' | 'conflict';

export async function resolveItem(db: pg.Pool, merchantId: string, key: string, action: ResolveAction, note: string | null, o: ReconcileOptions): Promise<ResolveResult> {
  if (!RESOLVE_ACTIONS.includes(action)) return 'invalid_action';
  const target = (await reconcile(db, merchantId, o)).items.find(i => i.key === key && QUEUE_STATUSES.has(i.status));
  if (!target) return 'not_found';
  if (target.resolution) return 'conflict';
  const r = await db.query(`insert into resolutions (merchant_id, request_key, action, status, source_errors, note)
    values ($1, $2, $3, $4, $5, $6) on conflict do nothing`, [merchantId, key, action, target.status, target.sourceErrors.join('; ') || null, note]);
  return r.rowCount ? 'resolved' : 'conflict';
}
