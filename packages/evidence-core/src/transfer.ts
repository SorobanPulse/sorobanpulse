import { xdr, Address, scValToNative, TransactionBuilder, Networks, FeeBumpTransaction, MuxedAccount, type Memo, type Operation } from '@stellar/stellar-sdk';
import type { RawEvent, RawTransaction } from './rpc-types.ts';

export type TransferKind = 'transfer' | 'mint' | 'burn' | 'clawback';
export type MemoType = 'none' | 'text' | 'id' | 'hash' | 'return';

export interface EventPart {
  eventId: string;
  ledger: number;
  closedAt: Date;
  txHash: string;
  opIndex: number;
  contractId: string;
  kind: TransferKind;
  asset: string;
  from: string | null;
  to: string | null;
  amount: bigint;
  toMuxedId: string | null;
}

export interface TxPart {
  memoType: MemoType;
  memo: string | null;
  feePayer: string;
  feeCharged: bigint;
}

export type Transfer = EventPart & TxPart & { authNonce: string | null };
export interface SorobanAuth { address: string; nonce: string; expirationLedger: number }
export type Normalized = { ok: true; part: EventPart } | { ok: false; skip: string } | { ok: false; issue: string };

const KINDS = new Set<string>(['transfer', 'mint', 'burn', 'clawback']);

type Parties = { from: string | null; to: string | null; asset: string };
type Value = { amount: bigint; toMuxedId: string | null };

const decode = (b64: string) => xdr.ScVal.fromXDR(b64, 'base64');
const addr = (v: xdr.ScVal | undefined) => Address.fromScVal(v as xdr.ScVal).toString();

function assetAt(topics: xdr.ScVal[], i: number, contractId: string): string {
  const t = topics[i];
  if (!t) return contractId;
  if (t.type !== 'scvString') throw new Error('asset topic is not a string');
  return scValToNative(t) as string;
}

function parties(kind: TransferKind, topics: xdr.ScVal[], contractId: string): Parties {
  if (kind === 'transfer') return { from: addr(topics[1]), to: addr(topics[2]), asset: assetAt(topics, 3, contractId) };
  if (kind === 'mint') return { from: null, to: addr(topics[1]), asset: assetAt(topics, 2, contractId) };
  return { from: addr(topics[1]), to: null, asset: assetAt(topics, 2, contractId) };
}

function muxedId(v: xdr.ScVal | undefined): string | null | undefined {
  if (!v) return null;
  if (v.type === 'scvU64') return String(scValToNative(v));
  if (v.type === 'scvString') return scValToNative(v) as string;
  if (v.type === 'scvBytes') return Buffer.from(scValToNative(v) as Uint8Array).toString('hex');
  return undefined;
}

function value(v: xdr.ScVal): Value | null {
  if (v.type === 'scvI128') return { amount: scValToNative(v) as bigint, toMuxedId: null };
  if (v.type !== 'scvMap') return null;
  const entries = new Map((v.map ?? []).map(e => [String(scValToNative(e.key)), e.val]));
  const amount = entries.get('amount');
  const toMuxedId = muxedId(entries.get('to_muxed_id'));
  if (amount?.type !== 'scvI128' || toMuxedId === undefined) return null;
  return { amount: scValToNative(amount) as bigint, toMuxedId };
}

export function normalizeEvent(e: RawEvent): Normalized {
  const topics = e.topic.map(decode);
  const kind = topics[0]?.type === 'scvSymbol' ? String(scValToNative(topics[0])) : 'non-symbol';
  if (!KINDS.has(kind)) return { ok: false, skip: kind };
  let p: Parties;
  try {
    p = parties(kind as TransferKind, topics, e.contractId);
  } catch {
    return { ok: false, issue: 'unparseable topics' };
  }
  const v = value(decode(e.value));
  if (!v) return { ok: false, issue: 'unparseable value' };
  if (v.amount < 0n) return { ok: false, issue: 'negative amount' };
  return {
    ok: true,
    part: {
      eventId: e.id, ledger: e.ledger, closedAt: new Date(e.ledgerClosedAt), txHash: e.txHash, opIndex: e.operationIndex,
      contractId: e.contractId, kind: kind as TransferKind, ...p, ...v,
    },
  };
}

const baseAccount = (a: string) => a.startsWith('M') ? MuxedAccount.fromAddress(a, '0').baseAccount().accountId() : a;
const bytes = (v: unknown) => Buffer.from(v as Uint8Array);

function memoOf(m: Memo): Pick<TxPart, 'memoType' | 'memo'> {
  if (m.type === 'none') return { memoType: 'none', memo: null };
  if (m.type === 'text') return { memoType: 'text', memo: typeof m.value === 'string' ? m.value : bytes(m.value).toString('utf8') };
  if (m.type === 'id') return { memoType: 'id', memo: String(m.value) };
  return { memoType: m.type, memo: bytes(m.value).toString('hex') };
}

function innerTx(envelopeXdr: string) {
  const env = TransactionBuilder.fromXDR(envelopeXdr, Networks.TESTNET);
  return env instanceof FeeBumpTransaction ? env.innerTransaction : env;
}

export function sorobanAuths(envelopeXdr: string): SorobanAuth[] {
  return innerTx(envelopeXdr).operations
    .flatMap(op => (op.type === 'invokeHostFunction' ? (op as Operation.InvokeHostFunction).auth ?? [] : []))
    .flatMap(entry => {
      const c = entry.credentials;
      const a = c.type === 'sorobanCredentialsAddress' ? c.address : c.type === 'sorobanCredentialsAddressV2' ? c.addressV2 : null;
      return a ? [{ address: Address.fromScAddress(a.address).toString(), nonce: String(a.nonce), expirationLedger: a.signatureExpirationLedger }] : [];
    });
}

export function authNonceFor(auths: SorobanAuth[], from: string | null): string | null {
  const nonces = new Set(auths.filter(a => a.address === from).map(a => a.nonce));
  return nonces.size === 1 ? [...nonces][0] : null;
}

export function txPart(tx: RawTransaction): TxPart {
  if (tx.status !== 'SUCCESS' || !tx.envelopeXdr || !tx.resultXdr) throw new Error(`transaction ${tx.status}`);
  const env = TransactionBuilder.fromXDR(tx.envelopeXdr, Networks.TESTNET);
  const feeBump = env instanceof FeeBumpTransaction;
  const inner = feeBump ? env.innerTransaction : env;
  return {
    ...memoOf(inner.memo),
    feePayer: baseAccount(feeBump ? env.feeSource : env.source),
    feeCharged: BigInt(xdr.TransactionResult.fromXDR(tx.resultXdr, 'base64').feeCharged),
  };
}
