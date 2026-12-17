import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { x402ResourceServer, x402HTTPResourceServer } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { extractPaymentIdentifier } from '@x402/extensions/payment-identifier';
import { sorobanAuths, type Queryable } from '@sorobanpulse/evidence-core';

export type MerchantEventKind = 'request' | 'quoted' | 'verified' | 'verify_failed' | 'settled' | 'settle_failed' | 'canceled';
export const CAPTURE_EXTENSION = 'sorobanpulse';

export interface MerchantEvent {
  merchantId: string;
  eventKey: string;
  kind: MerchantEventKind;
  occurredAt?: Date;
  endpoint?: string | null;
  facilitator?: string | null;
  network?: string | null;
  asset?: string | null;
  payTo?: string | null;
  amount?: bigint | null;
  payer?: string | null;
  paymentId?: string | null;
  authNonce?: string | null;
  authExpirationLedger?: number | null;
  txHash?: string | null;
  httpStatus?: number | null;
  reason?: string | null;
  message?: string | null;
}

export interface CaptureOptions {
  merchantId: string;
  facilitator?: string;
  onError?: (err: unknown) => void;
}

type Fields = Partial<Omit<MerchantEvent, 'merchantId' | 'eventKey' | 'kind'>>;
type Recorded = Fields & { kind: MerchantEventKind };

export async function migrateSorobanpulse(db: Queryable): Promise<void> {
  await db.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
}

export async function insertMerchantEvent(db: Queryable, e: MerchantEvent): Promise<boolean> {
  const r = await db.query(`insert into merchant_events (merchant_id, event_key, kind, occurred_at, endpoint, facilitator, network, asset, pay_to,
    amount, payer, payment_id, auth_nonce, auth_expiration_ledger, tx_hash, http_status, reason, message)
    values ($1, $2, $3, coalesce($4, now()), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) on conflict do nothing`,
    [e.merchantId, e.eventKey, e.kind, e.occurredAt ?? null, e.endpoint ?? null, e.facilitator ?? null, e.network ?? null, e.asset ?? null,
      e.payTo ?? null, e.amount?.toString() ?? null, e.payer ?? null, e.paymentId ?? null, e.authNonce ?? null, e.authExpirationLedger ?? null,
      e.txHash || null, e.httpStatus ?? null, e.reason ?? null, e.message ?? null]);
  return (r.rowCount ?? 0) > 0;
}

function pathOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url, 'http://local').pathname;
  } catch {
    return null;
  }
}

function payloadAuth(p: PaymentPayload): Fields {
  try {
    const auths = sorobanAuths(String(p.payload.transaction));
    if (auths.length !== 1) return {};
    return { payer: auths[0].address, authNonce: auths[0].nonce, authExpirationLedger: auths[0].expirationLedger };
  } catch {
    return {};
  }
}

function payloadFields(p: PaymentPayload): Fields {
  return { ...payloadAuth(p), paymentId: extractPaymentIdentifier(p, false), endpoint: pathOf(p.resource?.url) };
}

function requirementFields(r: PaymentRequirements): Fields {
  return { network: r.network, asset: r.asset, payTo: r.payTo, amount: BigInt(r.amount) };
}

function safeRecorder(db: pg.Pool, o: CaptureOptions) {
  const onError = o.onError ?? ((err: unknown) => console.error('sorobanpulse capture failed', err));
  return async (fields: () => Recorded): Promise<void> => {
    try {
      await insertMerchantEvent(db, { merchantId: o.merchantId, eventKey: randomUUID(), facilitator: o.facilitator ?? null, ...fields() });
    } catch (err) {
      onError(err);
    }
  };
}

interface PaymentContext { paymentPayload: unknown; requirements: unknown }
const base = (c: PaymentContext): Fields => ({ ...requirementFields(c.requirements as PaymentRequirements), ...payloadFields(c.paymentPayload as PaymentPayload) });
const withPayer = (f: Recorded, payer: string | undefined): Recorded => (payer ? { ...f, payer } : f);

export function captureHooks(server: x402ResourceServer, db: pg.Pool, o: CaptureOptions): x402ResourceServer {
  const record = safeRecorder(db, o);
  server.registerExtension({
    key: CAPTURE_EXTENSION,
    enrichPaymentRequiredResponse: async (_declaration, c) => {
      for (const r of c.requirements) await record(() => ({ kind: 'quoted', ...requirementFields(r), endpoint: pathOf(c.resourceInfo.url) }));
      return undefined;
    },
  });
  return server
    .onAfterVerify(c => record(() => c.result.isValid
      ? withPayer({ ...base(c), kind: 'verified' }, c.result.payer)
      : { ...base(c), kind: 'verify_failed', reason: c.result.invalidReason, message: c.result.invalidMessage }))
    .onVerifyFailure(c => record(() => ({ ...base(c), kind: 'verify_failed', message: c.error.message })))
    .onAfterSettle(c => record(() => c.result.success
      ? withPayer({ ...base(c), kind: 'settled', txHash: c.result.transaction }, c.result.payer)
      : withPayer({ ...base(c), kind: 'settle_failed', txHash: c.result.transaction, reason: c.result.errorReason, message: c.result.errorMessage }, c.result.payer)))
    .onSettleFailure(c => record(() => ({ ...base(c), kind: 'settle_failed', message: c.error.message })))
    .onVerifiedPaymentCanceled(c => record(() => ({
      ...base(c), kind: 'canceled', reason: c.reason, httpStatus: c.responseStatus ?? null,
      message: c.error instanceof Error ? c.error.message : null,
    })));
}

export function captureRequests(http: x402HTTPResourceServer, db: pg.Pool, o: CaptureOptions): x402HTTPResourceServer {
  const record = safeRecorder(db, o);
  return http.onProtectedRequest(c => record(() => {
    const paid = c.paymentHeader ? payloadFields(decodePaymentSignatureHeader(c.paymentHeader)) : {};
    return { ...paid, kind: 'request', endpoint: c.path };
  }));
}
