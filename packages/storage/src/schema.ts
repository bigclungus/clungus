import { foregroundHandoffSuffix } from "../../core/src/job-card.js";

export const schemaVersion = 1;

export const schema = `
CREATE TABLE IF NOT EXISTS clungus_rooms (
    room_id text PRIMARY KEY,
    route jsonb NOT NULL,
    last_seq integer NOT NULL DEFAULT 0,
    cursor integer NOT NULL DEFAULT 0 CHECK (cursor >= 0 AND cursor <= last_seq)
);

CREATE TABLE IF NOT EXISTS clungus_events (
    room_id text NOT NULL REFERENCES clungus_rooms,
    seq integer NOT NULL,
    kind text NOT NULL CHECK (kind IN ('inbound', 'delivered', 'job_result')),
    source_id text NOT NULL,
    author_name text NOT NULL,
    content text NOT NULL,
    metadata jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (room_id, seq),
    UNIQUE (room_id, kind, source_id)
);
CREATE INDEX IF NOT EXISTS clungus_history_search ON clungus_events
    USING gin (to_tsvector('simple', content));
CREATE INDEX IF NOT EXISTS clungus_discord_receipts ON clungus_events
    (room_id, (metadata->>'messageId')) WHERE kind='delivered';
CREATE INDEX IF NOT EXISTS clungus_parent_rooms ON clungus_rooms ((route->>'parentId'));

CREATE TABLE IF NOT EXISTS clungus_discord_images (
    room_id text NOT NULL,
    seq integer NOT NULL,
    attachment_id text NOT NULL,
    mime_type text NOT NULL,
    data bytea NOT NULL CHECK (octet_length(data) BETWEEN 1 AND 8388608),
    PRIMARY KEY (room_id, seq, attachment_id),
    FOREIGN KEY (room_id, seq) REFERENCES clungus_events (room_id, seq) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS clungus_discord_admissions (
    admitted_id text PRIMARY KEY,
    baseline numeric(20,0) NOT NULL CHECK (baseline BETWEEN 0 AND 18446744073709551615)
);
CREATE TABLE IF NOT EXISTS clungus_discord_recovery (
    channel_id text PRIMARY KEY,
    through_id numeric(20,0) NOT NULL CHECK (through_id BETWEEN 0 AND 18446744073709551615)
);

CREATE TABLE IF NOT EXISTS clungus_compactions (
    room_id text NOT NULL,
    from_seq integer NOT NULL CHECK (from_seq > 0),
    through_seq integer NOT NULL CHECK (through_seq >= from_seq),
    summary text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id,from_seq),
    UNIQUE (room_id,through_seq),
    FOREIGN KEY (room_id,from_seq) REFERENCES clungus_events (room_id,seq),
    FOREIGN KEY (room_id,through_seq) REFERENCES clungus_events (room_id,seq)
);

CREATE TABLE IF NOT EXISTS clungus_jobs (
    room_id text NOT NULL REFERENCES clungus_rooms,
    job_id text NOT NULL,
    objective text NOT NULL,
    status text NOT NULL CONSTRAINT clungus_jobs_lifecycle
        CHECK (status IN ('running', 'waiting', 'completed', 'failed', 'cancelled', 'needs_attention')),
    detail text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, job_id)
);

ALTER TABLE clungus_jobs ADD COLUMN IF NOT EXISTS retry_of text;
ALTER TABLE clungus_jobs ADD COLUMN IF NOT EXISTS thread_room_id text REFERENCES clungus_rooms(room_id);
CREATE INDEX IF NOT EXISTS clungus_jobs_thread ON clungus_jobs(thread_room_id) WHERE thread_room_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS clungus_job_cards (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_id text NOT NULL,
    job_id text NOT NULL,
    message_id text,
    attempted_at timestamptz,
    fingerprint text,
    rendered_version text,
    stopping boolean NOT NULL DEFAULT false,
    settled boolean NOT NULL DEFAULT false,
    next_check timestamptz NOT NULL DEFAULT now(),
    UNIQUE (room_id, job_id),
    FOREIGN KEY (room_id, job_id) REFERENCES clungus_jobs(room_id, job_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS clungus_job_cards_due ON clungus_job_cards(next_check,id) WHERE NOT settled;
INSERT INTO clungus_job_cards(room_id,job_id)
    SELECT j.room_id,j.job_id FROM clungus_jobs j JOIN clungus_rooms r USING(room_id)
    WHERE j.status IN ('running','waiting') AND r.route->>'guildId' IS NOT NULL
      AND NOT (starts_with(j.job_id,j.room_id) AND substr(j.job_id,length(j.room_id)+1) ~ '${foregroundHandoffSuffix}')
    ON CONFLICT (room_id,job_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS clungus_job_runs (
    job_id text NOT NULL,
    run_id text NOT NULL,
    started_at timestamptz NOT NULL,
    transcript text NOT NULL,
    PRIMARY KEY(job_id,run_id)
);
CREATE INDEX IF NOT EXISTS clungus_job_runs_latest ON clungus_job_runs(job_id,started_at DESC);
DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='clungus_jobs'::regclass AND conname='clungus_jobs_lifecycle') THEN
        ALTER TABLE clungus_jobs DROP CONSTRAINT IF EXISTS clungus_jobs_status_check;
        ALTER TABLE clungus_jobs ADD CONSTRAINT clungus_jobs_lifecycle
            CHECK (status IN ('running', 'waiting', 'completed', 'failed', 'cancelled', 'needs_attention'));
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS clungus_job_successor ON clungus_jobs (room_id,retry_of) WHERE retry_of IS NOT NULL;

CREATE TABLE IF NOT EXISTS clungus_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_id text NOT NULL REFERENCES clungus_rooms,
    kind text NOT NULL CHECK (kind IN ('send', 'wake')),
    text text NOT NULL,
    turn_cursor integer,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'done', 'parked')),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_until timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    receipt text,
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS reply_to_id text;
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS update_key text;
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS served_model text;
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS model_source jsonb;
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS source_cursor integer;
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS attachment_name text;
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS attachment_mime text;
ALTER TABLE clungus_outbox ADD COLUMN IF NOT EXISTS attachment_data bytea;
CREATE TABLE IF NOT EXISTS clungus_turn_sources (
    room_id text NOT NULL, seq integer NOT NULL, turn_cursor integer NOT NULL,
    PRIMARY KEY (room_id,seq), FOREIGN KEY (room_id,seq) REFERENCES clungus_events ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS clungus_outbox_receipt ON clungus_outbox(room_id,receipt) WHERE kind='send' AND receipt IS NOT NULL;
CREATE TABLE IF NOT EXISTS clungus_feedback (
    guild_id text NOT NULL, channel_id text NOT NULL, message_id text NOT NULL, reviewer_id text NOT NULL,
    field text NOT NULL CHECK (field IN ('voice','participation','rewrite')),
    value text CHECK (length(value) BETWEEN 1 AND 2000),
    interaction_id numeric(20,0) NOT NULL,
    author_kind text NOT NULL CHECK (author_kind IN ('clungus','human')),
    turn_cursor integer, served_model text,
    PRIMARY KEY (guild_id,channel_id,message_id,reviewer_id,field)
);
CREATE INDEX IF NOT EXISTS clungus_outbox_turn_replies ON clungus_outbox (room_id, turn_cursor DESC, id)
    WHERE turn_cursor IS NOT NULL AND kind='send';
CREATE UNIQUE INDEX IF NOT EXISTS clungus_outbox_update_key ON clungus_outbox(room_id,update_key) WHERE update_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS clungus_outbox_pending ON clungus_outbox (available_at, id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS clungus_outbox_leases ON clungus_outbox (lease_until) WHERE state = 'leased';
CREATE INDEX IF NOT EXISTS clungus_outbox_attempted_sends ON clungus_outbox (room_id, id)
    WHERE kind='send' AND attempts>0 AND state<>'done';
CREATE INDEX IF NOT EXISTS clungus_outbox_sends ON clungus_outbox (room_id, id)
    WHERE kind = 'send' AND state IN ('pending', 'leased');
CREATE TABLE IF NOT EXISTS clungus_schema (
    id integer PRIMARY KEY CHECK (id = 1),
    version integer NOT NULL
);
INSERT INTO clungus_schema(id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;
`
