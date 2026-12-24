ALTER TABLE drafts ADD COLUMN private_publication boolean NOT NULL DEFAULT false;
CREATE TABLE sync_outbox (
  external_instruction_id TEXT NOT NULL,
  version BIGINT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  PRIMARY KEY(external_instruction_id,version)
);
CREATE INDEX sync_outbox_pending_idx ON sync_outbox(next_attempt) WHERE sent_at IS NULL;