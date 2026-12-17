CREATE TABLE IF NOT EXISTS transfers (
  event_id    text PRIMARY KEY,
  ledger      integer NOT NULL,
  closed_at   timestamptz NOT NULL,
  tx_hash     text NOT NULL,
  op_index    integer NOT NULL,
  contract_id text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('transfer','mint','burn','clawback')),
  asset       text NOT NULL,
  from_addr   text,
  to_addr     text,
  amount      numeric(39,0) NOT NULL CHECK (amount >= 0),
  to_muxed_id text,
  memo_type   text NOT NULL CHECK (memo_type IN ('none','text','id','hash','return')),
  memo        text CHECK ((memo_type = 'none') = (memo IS NULL)),
  fee_payer   text NOT NULL,
  fee_charged numeric(39,0) NOT NULL,
  auth_nonce  text
);
CREATE INDEX IF NOT EXISTS transfers_tx_hash ON transfers (tx_hash);
CREATE INDEX IF NOT EXISTS transfers_auth ON transfers (from_addr, auth_nonce) WHERE auth_nonce IS NOT NULL;
CREATE TABLE IF NOT EXISTS checkpoints (
  stream text PRIMARY KEY, last_ledger integer NOT NULL, cursor text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ledger_gaps (
  stream text NOT NULL, from_ledger integer NOT NULL, to_ledger integer NOT NULL,
  reason text NOT NULL CHECK (reason IN ('RETENTION_EXCEEDED','RPC_RANGE_REJECTED')),
  detected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (stream, from_ledger, to_ledger), CHECK (from_ledger <= to_ledger)
);
CREATE TABLE IF NOT EXISTS ingest_issues (
  event_id text PRIMARY KEY, ledger integer NOT NULL, tx_hash text NOT NULL,
  reason text NOT NULL, raw jsonb NOT NULL, seen_at timestamptz NOT NULL DEFAULT now()
);
