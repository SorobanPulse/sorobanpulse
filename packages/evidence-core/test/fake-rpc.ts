import { RpcError, type EvidenceRpc } from '../src/rpc.ts';
import type { RawEvent, RawTransaction } from '../src/rpc-types.ts';

export type FakeRpc = EvidenceRpc & { calls: string[]; oldestLedger: number; latestLedger: number; events: RawEvent[] };

const endCursor = (through: number) => `${String((BigInt(through + 1) << 32n) - 1n).padStart(19, '0')}-4294967295`;

export function fakeRpc(o: {
  events: RawEvent[]; txs: Record<string, RawTransaction>; oldestLedger: number; latestLedger: number;
  failGetEventsOnCall?: number; rejectRangeOnCall?: number; scanCap?: number; healthDelayMs?: number;
}): FakeRpc {
  let n = 0;
  const cap = o.scanCap ?? 10_000;
  const f: FakeRpc = {
    calls: [], oldestLedger: o.oldestLedger, latestLedger: o.latestLedger,
    events: [...o.events].sort((a, b) => a.id.localeCompare(b.id)),
    async getHealth() {
      f.calls.push('getHealth');
      if (o.healthDelayMs) await new Promise(r => setTimeout(r, o.healthDelayMs));
      return { status: 'healthy', latestLedger: f.latestLedger, oldestLedger: f.oldestLedger };
    },
    async getEvents(r) {
      n++;
      f.calls.push(`getEvents start=${r.startLedger}`);
      if (n === o.failGetEventsOnCall) throw new Error('rpc unavailable');
      const outOfRange = r.startLedger < f.oldestLedger || r.startLedger > f.latestLedger;
      if (n === o.rejectRangeOnCall || outOfRange) throw new RpcError(-32600, `startLedger must be within the ledger range: ${f.oldestLedger} - ${f.latestLedger}`);
      const to = Math.min(r.endLedger - 1, r.startLedger + cap - 1, f.latestLedger);
      const page = f.events.filter(e => e.ledger >= r.startLedger && e.ledger <= to).slice(0, r.limit);
      const full = page.length === r.limit;
      return { events: page, cursor: full ? page.at(-1)!.id : endCursor(to), latestLedger: f.latestLedger, oldestLedger: f.oldestLedger };
    },
    async getTransaction(hash) {
      f.calls.push(`getTransaction ${hash}`);
      return o.txs[hash] ?? { status: 'NOT_FOUND' };
    },
  };
  return f;
}
