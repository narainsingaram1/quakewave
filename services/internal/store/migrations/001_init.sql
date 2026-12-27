CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE stations (
    id          text PRIMARY KEY,
    position    geography(Point, 4326) NOT NULL,
    channels    text[] NOT NULL DEFAULT '{}',
    sensitivity double precision[] NOT NULL DEFAULT '{}',
    status      text NOT NULL DEFAULT 'unknown'
);
CREATE INDEX stations_position ON stations USING gist (position);

CREATE TABLE targets (
    id         text PRIMARY KEY,
    name       text NOT NULL,
    position   geography(Point, 4326) NOT NULL,
    population integer NOT NULL
);

CREATE TABLE runs (
    id            text PRIMARY KEY,
    kind          text NOT NULL CHECK (kind IN ('replay', 'live')),
    replay_id     text NOT NULL DEFAULT '',
    status        text NOT NULL,
    speed         double precision NOT NULL,
    code_version  text NOT NULL DEFAULT '',
    model_version text NOT NULL DEFAULT '',
    faults        text[] NOT NULL DEFAULT '{}',
    started_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE picks (
    id            text PRIMARY KEY,
    run_id        text NOT NULL,
    station       text NOT NULL,
    phase         text NOT NULL CHECK (phase IN ('P', 'S')),
    onset         timestamptz NOT NULL,
    confidence    real NOT NULL,
    model_version text NOT NULL,
    saved_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX picks_run_onset ON picks (run_id, onset);

-- The current state of each earthquake.
CREATE TABLE events (
    run_id     text NOT NULL,
    id         text NOT NULL,
    revision   integer NOT NULL,
    status     text NOT NULL,
    origin     timestamptz NOT NULL,
    epicenter  geography(Point, 4326) NOT NULL,
    depth_km   double precision NOT NULL,
    magnitude  double precision NOT NULL,
    PRIMARY KEY (run_id, id)
);
CREATE INDEX events_epicenter ON events USING gist (epicenter);

-- Every estimate ever made. Rows are only added, never changed.
CREATE TABLE event_revisions (
    run_id     text NOT NULL,
    event_id   text NOT NULL,
    revision   integer NOT NULL,
    decided_at timestamptz NOT NULL,
    estimate   jsonb NOT NULL,
    saved_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, event_id, revision)
);

-- The unique key is what makes a repeated message harmless.
CREATE TABLE alerts (
    run_id     text NOT NULL,
    event_id   text NOT NULL,
    revision   integer NOT NULL,
    state      text NOT NULL CHECK (state IN ('candidate', 'issued', 'updated', 'cancelled', 'ended')),
    message_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, event_id, revision)
);

-- Messages written in the same transaction as the alert they announce.
CREATE TABLE outbox (
    id         bigserial PRIMARY KEY,
    topic      text NOT NULL,
    key        text NOT NULL,
    payload    bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    sent_at    timestamptz
);
CREATE INDEX outbox_unsent ON outbox (id) WHERE sent_at IS NULL;

CREATE TABLE benchmark_results (
    benchmark  text NOT NULL,
    detector   text NOT NULL,
    earthquake text NOT NULL,
    result     jsonb NOT NULL,
    saved_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (benchmark, detector, earthquake)
);

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'event_revisions is append-only';
END $$;
CREATE TRIGGER event_revisions_append_only BEFORE UPDATE ON event_revisions
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
