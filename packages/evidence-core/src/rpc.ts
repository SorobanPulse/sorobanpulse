import type { GetEventsResult, HealthResult, RawTransaction } from './rpc-types.ts';

export interface EventFilter { type: 'contract'; contractIds: string[]; topics: string[][] }

export interface EvidenceRpc {
  getHealth(): Promise<HealthResult>;
  getEvents(r: { startLedger: number; endLedger: number; filters: EventFilter[]; limit: number }): Promise<GetEventsResult>;
  getTransaction(hash: string): Promise<RawTransaction>;
}

export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export function scannedThrough(cursor: string): number {
  const m = /^(\d+)-\d+$/.exec(cursor);
  if (!m) throw new Error(`unrecognized RPC cursor: ${cursor}`);
  const toid = BigInt(m[1]);
  const ledger = Number(toid >> 32n);
  return (toid & 0xffffffffn) === 0xffffffffn ? ledger : ledger - 1;
}

async function call<T>(url: string, method: string, params?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = await res.json() as { result?: T; error?: { code: number; message: string } };
  if (body.error) throw new RpcError(body.error.code, body.error.message);
  return body.result as T;
}

export function stellarRpc(url: string): EvidenceRpc {
  return {
    getHealth: () => call(url, 'getHealth'),
    getEvents: r => call(url, 'getEvents', { startLedger: r.startLedger, endLedger: r.endLedger, filters: r.filters, pagination: { limit: r.limit } }),
    getTransaction: hash => call(url, 'getTransaction', { hash }),
  };
}
