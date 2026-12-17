export interface RawEvent {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  operationIndex: number;
  transactionIndex: number;
  txHash: string;
  topic: string[];
  value: string;
}

export interface RawTransaction {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  ledger?: number;
  createdAt?: string | number;
  envelopeXdr?: string;
  resultXdr?: string;
}

export interface GetEventsResult {
  events: RawEvent[];
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
}

export interface HealthResult {
  status: string;
  latestLedger: number;
  oldestLedger: number;
}
