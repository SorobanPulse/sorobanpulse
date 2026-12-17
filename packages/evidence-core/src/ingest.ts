import type pg from 'pg';
import { xdr, Address } from '@stellar/stellar-sdk';
import { withTx } from './db.ts';
import { loadCheckpoint, recordGap, writePage, type GapReason, type Issue, type Page } from './ledger.ts';
import { RpcError, scannedThrough, type EventFilter, type EvidenceRpc } from './rpc.ts';
import type { GetEventsResult, RawEvent } from './rpc-types.ts';
import { normalizeEvent, txPart, sorobanAuths, authNonceFor, type EventPart, type TxPart, type SorobanAuth } from './transfer.ts';

export interface WatchConfig { contractIds: string[]; addresses: string[] }

export interface IngestOptions {
  db: pg.Pool;
  rpc: EvidenceRpc;
  stream: string;
  watch: WatchConfig;
  startLedger: number;
  pageLimit?: number;
  scanWindow?: number;
}

export interface RunReport {
  status: 'ok' | 'locked';
  pages: number;
  inserted: number;
  duplicates: number;
  skipped: Record<string, number>;
  issues: number;
  gaps: { fromLedger: number; toLedger: number; reason: GapReason }[];
  lastLedger: number | null;
  startedAt: Date;
  finishedAt: Date;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR('base64');

// ponytail: 5 addresses per stream (RPC filter limit); run more streams if needed
export function buildFilters(w: WatchConfig): EventFilter[] {
  if (w.addresses.length > 5) throw new Error('at most 5 watched addresses');
  if (w.contractIds.length > 5) throw new Error('at most 5 contract ids');
  return w.addresses.map(a => {
    const addr = new Address(a).toScVal().toXDR('base64');
    return {
      type: 'contract',
      contractIds: w.contractIds,
      topics: [[sym('transfer'), '*', addr, '**'], [sym('transfer'), addr, '**'], [sym('mint'), addr, '**'], [sym('burn'), addr, '**'], [sym('clawback'), addr, '**']],
    };
  });
}

const MAX_LIMIT = 10_000;
const isRangeRejection = (err: unknown) => err instanceof RpcError && err.code === -32600 && /startLedger|endLedger|cursor/i.test(err.message);

async function fetchWindow(o: IngestOptions, filters: EventFilter[], start: number, end: number) {
  for (let limit = o.pageLimit ?? 200; ; limit = Math.min(limit * 2, MAX_LIMIT)) {
    const res = await o.rpc.getEvents({ startLedger: start, endLedger: end, filters, limit });
    const full = res.events.length >= limit;
    if (!full || res.events.at(-1)!.ledger > start) return { res, full };
    if (limit === MAX_LIMIT) throw new Error(`more than ${MAX_LIMIT} watched events in ledger ${start}`);
  }
}

function completeLedgers(res: GetEventsResult, full: boolean): { events: RawEvent[]; lastLedger: number } {
  if (!full) return { events: res.events, lastLedger: scannedThrough(res.cursor) };
  const last = res.events.at(-1)!.ledger;
  return { events: res.events.filter(e => e.ledger < last), lastLedger: last - 1 };
}

async function buildPage(o: IngestOptions, events: RawEvent[], lastLedger: number, report: RunReport): Promise<Page> {
  const parts: EventPart[] = [];
  const issues: Issue[] = [];
  for (const e of events) {
    const n = normalizeEvent(e);
    if (n.ok) parts.push(n.part);
    else if ('skip' in n) report.skipped[n.skip] = (report.skipped[n.skip] ?? 0) + 1;
    else issues.push({ eventId: e.id, ledger: e.ledger, txHash: e.txHash, reason: n.issue, raw: e });
  }
  const txs = new Map<string, { part: TxPart; auths: SorobanAuth[] }>();
  for (const hash of new Set(parts.map(p => p.txHash))) {
    const raw = await o.rpc.getTransaction(hash);
    txs.set(hash, { part: txPart(raw), auths: sorobanAuths(raw.envelopeXdr!) });
  }
  return {
    transfers: parts.map(p => {
      const tx = txs.get(p.txHash)!;
      return { ...p, ...tx.part, authNonce: authNonceFor(tx.auths, p.from) };
    }),
    issues,
    checkpoint: { stream: o.stream, lastLedger, cursor: null },
  };
}

async function addGap(o: IngestOptions, report: RunReport, fromLedger: number, toLedger: number, reason: GapReason) {
  await recordGap(o.db, { stream: o.stream, fromLedger, toLedger, reason });
  report.gaps.push({ fromLedger, toLedger, reason });
}

async function run(o: IngestOptions, report: RunReport): Promise<void> {
  const window = o.scanWindow ?? 2000;
  const filters = buildFilters(o.watch);
  const health = await o.rpc.getHealth();
  const cp = await loadCheckpoint(o.db, o.stream);
  let next = cp ? cp.lastLedger + 1 : o.startLedger;
  let latest = health.latestLedger;
  if (next < health.oldestLedger) {
    await addGap(o, report, next, health.oldestLedger - 1, 'RETENTION_EXCEEDED');
    next = health.oldestLedger;
  }
  let retried = false;
  while (next <= latest) {
    let got: { res: GetEventsResult; full: boolean };
    try {
      got = await fetchWindow(o, filters, next, Math.min(next + window, latest + 1));
    } catch (err) {
      if (retried || !isRangeRejection(err)) throw err;
      retried = true;
      const h = await o.rpc.getHealth();
      if (next < h.oldestLedger) {
        await addGap(o, report, next, h.oldestLedger - 1, 'RPC_RANGE_REJECTED');
        next = h.oldestLedger;
      }
      latest = h.latestLedger;
      continue;
    }
    const { events, lastLedger } = completeLedgers(got.res, got.full);
    if (lastLedger < next) throw new Error(`RPC made no progress at ledger ${next}`);
    const page = await buildPage(o, events, lastLedger, report);
    const w = await withTx(o.db, c => writePage(c, page));
    report.pages++;
    report.inserted += w.inserted;
    report.duplicates += w.duplicates;
    report.issues += page.issues.length;
    report.lastLedger = lastLedger;
    next = lastLedger + 1;
    latest = Math.max(latest, got.res.latestLedger);
  }
}

export async function ingestOnce(o: IngestOptions): Promise<RunReport> {
  const report: RunReport = {
    status: 'ok', pages: 0, inserted: 0, duplicates: 0, skipped: {}, issues: 0, gaps: [], lastLedger: null,
    startedAt: new Date(), finishedAt: new Date(),
  };
  const lock = await o.db.connect();
  let locked = false;
  try {
    locked = (await lock.query('select pg_try_advisory_lock(hashtext($1)) ok', [o.stream])).rows[0].ok;
    if (!locked) report.status = 'locked';
    else await run(o, report);
    report.finishedAt = new Date();
    return report;
  } finally {
    if (locked) await lock.query('select pg_advisory_unlock(hashtext($1))', [o.stream]).catch(() => {});
    lock.release();
  }
}
