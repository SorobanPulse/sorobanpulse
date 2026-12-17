import type pg from 'pg';
import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { withTx, writePage, type Transfer } from '@sorobanpulse/evidence-core';
import { insertMerchantEvent, type MerchantEvent } from './capture.ts';
import { reconcile, STATUSES, type RequestStatus, type Totals } from './reconcile.ts';

const NETWORK = 'stellar:testnet';
const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const USDC = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const FACILITATOR = 'https://x402.org/facilitator';
const FEE_SPONSOR = 'GC6CSXBV4C6RL3HEDTW57KXYXSSXKAWKGYDEOSATXM3XNKXSR2VRYN3K';
const FAR_FUTURE = 10_000_000;

type Outcome = 'delivered' | 'delivered_retry' | 'timeout_landed' | 'upfront_failed' | 'settle_failed_expired' | 'settle_failed_pending'
  | 'verify_failed' | 'canceled_before_settle' | 'mismatch' | 'duplicate' | 'unconfirmed';
const OUTCOMES: [Outcome, number, RequestStatus][] = [
  ['delivered', 50, 'PAID_DELIVERED'], ['delivered_retry', 10, 'PAID_DELIVERED'], ['timeout_landed', 6, 'PAID_BUT_REJECTED'],
  ['upfront_failed', 6, 'PAID_BUT_REJECTED'], ['settle_failed_expired', 6, 'NOT_PAID'], ['settle_failed_pending', 4, 'SETTLEMENT_UNRESOLVED'],
  ['verify_failed', 5, 'NOT_PAID'], ['canceled_before_settle', 4, 'NOT_PAID'], ['mismatch', 3, 'MISMATCH'], ['duplicate', 3, 'DUPLICATE_PAYMENT'],
  ['unconfirmed', 3, 'UNCONFIRMED'],
];

export type ReplayStep = { type: 'merchant'; event: MerchantEvent } | { type: 'chain'; stream: string; transfers: Transfer[]; lastLedger: number };
export interface ReplayMerchant { merchantId: string; stream: string; payTo: string }
export interface ReplayFixture {
  seed: number;
  network: string;
  events: number;
  merchants: ReplayMerchant[];
  merchantSteps: ReplayStep[];
  chainSteps: Record<string, ReplayStep[]>;
  expected: Record<string, Record<RequestStatus, number>>;
  stats: { payments: number; duplicateMerchantEvents: number; duplicateChainEvents: number; delayedSettlements: number };
}
export interface ReplayRun {
  orderSeed: number;
  crashAfter: number | null;
  events: number;
  stepsApplied: number;
  durationMs: number;
  eventsPerSec: number;
  totals: Record<string, Totals>;
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weighted<T>(rand: () => number, items: [T, number, ...unknown[]][]): [T, number, ...unknown[]] {
  let r = rand() * items.reduce((a, i) => a + i[1], 0);
  for (const i of items) if ((r -= i[1]) < 0) return i;
  return items[items.length - 1];
}

export function syntheticFixture(seed: number, size = 2000): ReplayFixture {
  const rand = prng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
  const account = () => Keypair.fromRawEd25519Seed(Buffer.from(Array.from({ length: 32 }, () => Math.floor(rand() * 256)))).publicKey();
  const hash = (s: string) => createHash('sha256').update(`${seed}:${s}`).digest('hex');
  const merchants = [
    { merchantId: 'acme-weather', stream: 'replay-acme', payTo: account() },
    { merchantId: 'globex-data', stream: 'replay-globex', payTo: account() },
  ];
  const payers = Array.from({ length: 20 }, account);
  const expected = Object.fromEntries(merchants.map(m => [m.merchantId, Object.fromEntries(STATUSES.map(s => [s, 0]))])) as ReplayFixture['expected'];
  const events: MerchantEvent[] = [];
  const transfers: Transfer[] = [];
  const perLedger = new Map<number, number>();
  const t0 = Date.UTC(2026, 11, 14);
  let delayed = 0;
  let payments = 0;

  const land = (m: ReplayMerchant, payer: string, nonce: string, txHash: string, amount: bigint, ledger: number) => {
    const j = perLedger.get(ledger) ?? 0;
    perLedger.set(ledger, j + 1);
    transfers.push({
      eventId: `${String((BigInt(ledger) << 32n) | (BigInt(j + 1) << 12n)).padStart(19, '0')}-0000000000`, ledger, closedAt: new Date(t0 + ledger * 5000),
      txHash, opIndex: 0, contractId: SAC, kind: 'transfer', asset: USDC, from: payer, to: m.payTo, amount, toMuxedId: null,
      memoType: 'none', memo: null, feePayer: FEE_SPONSOR, feeCharged: 100n, authNonce: nonce,
    });
  };

  while (events.length + transfers.length < size - 120) {
    const i = payments++;
    const m = rand() < 0.65 ? merchants[0] : merchants[1];
    const [outcome, , status] = weighted(rand, OUTCOMES) as [Outcome, number, RequestStatus];
    const payer = pick(payers);
    const amount = pick([50000n, 100000n, 200000n]);
    const endpoint = pick(['/weather', '/report', '/forecast']);
    const ledger = 10_000 + i * 2;
    const expiration = outcome === 'settle_failed_pending' ? FAR_FUTURE : ledger + 12;
    const nonce = String(i * 10 + 1);
    let k = 0;
    const ev = (kind: MerchantEvent['kind'], o: Partial<MerchantEvent> = {}) => events.push({
      merchantId: m.merchantId, eventKey: `${m.merchantId}:${i}:${k}`, occurredAt: new Date(t0 + (i * 10 + k++) * 1000), kind, endpoint,
      facilitator: FACILITATOR, network: NETWORK, asset: SAC, payTo: m.payTo, amount, payer, paymentId: `pay_${hash(`pid${i}`).slice(0, 24)}`,
      authNonce: nonce, authExpirationLedger: expiration, ...o,
    });
    const tx = (tag: string) => hash(`tx${i}${tag}`);
    expected[m.merchantId][status]++;
    if (rand() < 0.4) {
      ev('request', { network: null, asset: null, payTo: null, amount: null, payer: null, paymentId: null, authNonce: null, authExpirationLedger: null });
      ev('quoted', { payer: null, paymentId: null, authNonce: null, authExpirationLedger: null });
    }
    ev('request', { network: null, asset: null, payTo: null, amount: null });
    if (outcome === 'delivered_retry') for (let r = 0; r < 1 + Math.floor(rand() * 2); r++) ev('request', { network: null, asset: null, payTo: null, amount: null });
    if (outcome === 'verify_failed') { ev('verify_failed', { reason: 'insufficient_funds', message: 'payer balance too low' }); continue; }
    if (outcome !== 'upfront_failed') ev('verified');
    if (outcome === 'canceled_before_settle') { ev('canceled', { reason: 'handler_failed', httpStatus: 503 }); continue; }
    if (outcome === 'timeout_landed') {
      ev('settle_failed', { reason: 'settle_timeout', message: 'facilitator did not answer within 30s' });
      land(m, payer, nonce, tx('a'), amount, ledger);
      continue;
    }
    if (outcome === 'settle_failed_expired' || outcome === 'settle_failed_pending') { ev('settle_failed', { reason: 'invalid_transaction' }); continue; }
    ev('settled', { txHash: tx('a') });
    if (outcome === 'unconfirmed') continue;
    if (outcome === 'upfront_failed') ev('canceled', { reason: 'handler_failed', httpStatus: 500, message: 'report generator failed' });
    const late = outcome === 'delivered' && rand() < 0.3;
    if (late) delayed++;
    land(m, payer, nonce, tx('a'), outcome === 'mismatch' ? amount - 1n : amount, late ? ledger + 30 : ledger);
    if (outcome === 'duplicate') {
      const nonce2 = String(i * 10 + 2);
      ev('request', { network: null, asset: null, payTo: null, amount: null, authNonce: nonce2 });
      ev('settled', { txHash: tx('b'), authNonce: nonce2 });
      land(m, payer, nonce2, tx('b'), amount, ledger + 1);
    }
  }

  const finalLedger = Math.max(...transfers.map(t => t.ledger)) + 20;
  const chainSteps: Record<string, ReplayStep[]> = {};
  for (const m of merchants) {
    const pages = new Map<number, Transfer[]>();
    for (const t of transfers.filter(t => t.to === m.payTo).sort((a, b) => a.eventId.localeCompare(b.eventId))) {
      const w = Math.floor(t.ledger / 40) * 40 + 39;
      pages.set(w, [...(pages.get(w) ?? []), t]);
    }
    chainSteps[m.stream] = [...pages].map(([lastLedger, ts]) => ({ type: 'chain' as const, stream: m.stream, transfers: ts, lastLedger }));
    chainSteps[m.stream].push({ type: 'chain', stream: m.stream, transfers: [], lastLedger: finalLedger });
  }
  let duplicateChainEvents = 0;
  for (let d = 0; d < 3; d++) {
    const stream = pick(merchants).stream;
    const page = pick(chainSteps[stream].filter(s => s.type === 'chain' && s.transfers.length > 0));
    chainSteps[stream].push(page);
    if (page.type === 'chain') duplicateChainEvents += page.transfers.length;
  }
  const merchantSteps: ReplayStep[] = events.map(event => ({ type: 'merchant', event }));
  const duplicateMerchantEvents = size - events.length - transfers.length - duplicateChainEvents;
  if (duplicateMerchantEvents < 0) throw new Error('fixture overshoots its size');
  for (let d = 0; d < duplicateMerchantEvents; d++) merchantSteps.push({ type: 'merchant', event: pick(events) });
  return {
    seed, network: NETWORK, events: size, merchants, merchantSteps, chainSteps, expected,
    stats: { payments, duplicateMerchantEvents, duplicateChainEvents, delayedSettlements: delayed },
  };
}

export function ordered(f: ReplayFixture, orderSeed: number): ReplayStep[] {
  const rand = prng(orderSeed);
  const keyed = f.merchantSteps.map(s => ({ s, k: rand() }));
  for (const steps of Object.values(f.chainSteps)) {
    const ks = steps.map(() => rand()).sort((a, b) => a - b);
    steps.forEach((s, j) => keyed.push({ s, k: ks[j] }));
  }
  return keyed.sort((a, b) => a.k - b.k).map(x => x.s);
}

async function applySteps(db: pg.Pool, steps: ReplayStep[]): Promise<number> {
  for (const s of steps) {
    if (s.type === 'merchant') await insertMerchantEvent(db, s.event);
    else await withTx(db, c => writePage(c, { transfers: s.transfers, issues: [], checkpoint: { stream: s.stream, lastLedger: s.lastLedger, cursor: null } }));
  }
  return steps.length;
}

export async function replay(db: pg.Pool, f: ReplayFixture, o: { orderSeed: number; crashAfter?: number }): Promise<ReplayRun> {
  const steps = ordered(f, o.orderSeed);
  const started = performance.now();
  let stepsApplied = 0;
  if (o.crashAfter) stepsApplied += await applySteps(db, steps.slice(0, o.crashAfter));
  stepsApplied += await applySteps(db, steps);
  const totals: Record<string, Totals> = {};
  for (const m of f.merchants) totals[m.merchantId] = (await reconcile(db, m.merchantId, { network: f.network, stream: m.stream })).totals;
  const durationMs = Math.max(1, Math.round(performance.now() - started));
  return { orderSeed: o.orderSeed, crashAfter: o.crashAfter ?? null, events: f.events, stepsApplied, durationMs, eventsPerSec: Math.round((f.events * 1000) / durationMs), totals };
}
