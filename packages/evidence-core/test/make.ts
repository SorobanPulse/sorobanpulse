import { createHash } from 'node:crypto';
import { xdr, nativeToScVal, Address, Account, TransactionBuilder, Networks, Operation, TimeoutInfinite, type Memo } from '@stellar/stellar-sdk';
import type { RawEvent, RawTransaction } from '../src/rpc-types.ts';

type Topic = string | { address: string } | { i128: bigint };

const SUCCESS_RESULT = 'AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=';

function topicVal(t: Topic, i: number): xdr.ScVal {
  if (typeof t === 'string') return i === 0 ? xdr.ScVal.scvSymbol(t) : xdr.ScVal.scvString(t);
  if ('address' in t) return new Address(t.address).toScVal();
  return nativeToScVal(t.i128, { type: 'i128' });
}

function valueVal(v: unknown): xdr.ScVal {
  if (v instanceof xdr.ScVal) return v as xdr.ScVal;
  if (v && typeof v === 'object' && 'i128' in v) return nativeToScVal((v as { i128: bigint }).i128, { type: 'i128' });
  return nativeToScVal(v);
}

export function mapValue(amount: bigint, toMuxedId: xdr.ScVal): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(amount, { type: 'i128' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('to_muxed_id'), val: toMuxedId }),
  ]);
}

export function makeEvent(o: { topics: Topic[]; value: unknown; contractId?: string; ledger?: number; index?: number; txHash?: string }): RawEvent {
  const ledger = o.ledger ?? 100;
  const index = o.index ?? 0;
  return {
    type: 'contract',
    ledger,
    ledgerClosedAt: new Date(Date.UTC(2026, 11, 7) + ledger * 5000).toISOString(),
    contractId: o.contractId ?? 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    id: `${String((BigInt(ledger) << 32n) | (BigInt(index + 1) << 12n)).padStart(19, '0')}-0000000000`,
    operationIndex: 0,
    transactionIndex: index,
    txHash: o.txHash ?? createHash('sha256').update(`${ledger}-${index}`).digest('hex'),
    topic: o.topics.map((t, i) => topicVal(t, i).toXDR('base64')),
    value: valueVal(o.value).toXDR('base64'),
  };
}

export type Auth = { address: string; nonce: bigint; expirationLedger: number };
const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

function authEntry(a: Auth): xdr.SorobanAuthorizationEntry {
  const fn = new xdr.InvokeContractArgs({ contractAddress: new Address(SAC).toScAddress(), functionName: 'transfer', args: [] });
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new Address(a.address).toScAddress(), nonce: a.nonce, signatureExpirationLedger: a.expirationLedger, signature: xdr.ScVal.scvVoid() })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(fn), subInvocations: [] }),
  });
}

export function makeTx(o: { source: string; memo?: Memo; feeBumpSource?: string; feeCharged?: bigint; auths?: Auth[] }): RawTransaction {
  const op = o.auths
    ? Operation.invokeContractFunction({ contract: SAC, function: 'transfer', args: [], auth: o.auths.map(authEntry) })
    : Operation.bumpSequence({ bumpTo: '2' });
  let builder = new TransactionBuilder(new Account(o.source, '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(op)
    .setTimeout(TimeoutInfinite);
  if (o.memo) builder = builder.addMemo(o.memo);
  const inner = builder.build();
  const envelope = o.feeBumpSource
    ? TransactionBuilder.buildFeeBumpTransaction(o.feeBumpSource, '200', inner, Networks.TESTNET)
    : inner;
  const base = xdr.TransactionResult.fromXDR(SUCCESS_RESULT, 'base64');
  const result = new xdr.TransactionResult({ ...base, feeCharged: o.feeCharged ?? 100n });
  return { status: 'SUCCESS', envelopeXdr: envelope.toXDR(), resultXdr: result.toXDR('base64') };
}
