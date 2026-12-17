CREATE TABLE IF NOT EXISTS merchant_events (
  id          bigserial PRIMARY KEY,
  merchant_id text NOT NULL,
  event_key   text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('request','quoted','verified','verify_failed','settled','settle_failed','canceled')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  endpoint    text,
  facilitator text,
  network     text,
  asset       text,
  pay_to      text,
  amount      numeric(39,0) CHECK (amount >= 0),
  payer       text,
  payment_id  text,
  auth_nonce  text,
  auth_expiration_ledger integer,
  tx_hash     text,
  http_status integer,
  reason      text,
  message     text,
  UNIQUE (merchant_id, event_key),
  CHECK (kind = 'request' OR (network IS NOT NULL AND asset IS NOT NULL AND pay_to IS NOT NULL AND amount IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS merchant_events_one_per_tx
  ON merchant_events (merchant_id, kind, tx_hash) WHERE tx_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS resolutions (
  merchant_id   text NOT NULL,
  request_key   text NOT NULL,
  action        text NOT NULL CHECK (action IN ('refund','deliver','write_off')),
  status        text NOT NULL,
  source_errors text,
  note          text,
  resolved_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, request_key)
);
