-- Up Migration
-- Live Drop: who was connected with whom, reports about a person, the rules a person agreed to, and everything the gate kept in memory before
-- (so that two copies of the app can run). Only adds: the version before runs on these tables too.

-- peer_id = PairDrop's random number for this page: every copy of the gate finds the account behind it. seen_at: the copy that holds the connection is alive.
ALTER TABLE drops.live_connections ADD COLUMN peer_id uuid, ADD COLUMN seen_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX live_connections_peer_idx ON drops.live_connections (peer_id, created_at DESC);

-- The server introduced these two connections to each other. Two different people only. Goes away with the connections (30 days). NEVER file names or contents.
CREATE TABLE drops.live_meetings (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conn_a     uuid NOT NULL REFERENCES drops.live_connections ON DELETE CASCADE,
  conn_b     uuid NOT NULL REFERENCES drops.live_connections ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conn_a, conn_b),
  CHECK (conn_a < conn_b)
);
CREATE INDEX live_meetings_b_idx ON drops.live_meetings (conn_b);

-- Codes a person entered in the running ten minutes, and rooms the person was in (coming back is not a guess).
CREATE TABLE drops.live_guesses (user_sub text PRIMARY KEY, n int NOT NULL, since timestamptz NOT NULL DEFAULT now());
CREATE TABLE drops.live_rooms (user_sub text NOT NULL, room text NOT NULL, seen_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_sub, room));

-- The rules of Live Drop, accepted with a tick before the first use.
CREATE TABLE drops.live_rules (user_sub text NOT NULL, version int NOT NULL, accepted_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_sub, version));

-- A report about a person of a live drop.
ALTER TABLE drops.reports ADD COLUMN target_sub text, ADD COLUMN target_name text, ADD CHECK ((target_sub IS NULL) = (target_name IS NULL));
CREATE UNIQUE INDEX reports_person_once_idx ON drops.reports (target_sub, reporter_sub) WHERE status = 'open' AND target_sub IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'campus_drop_ro') THEN
    REVOKE ALL ON drops.live_rooms, drops.live_guesses FROM campus_drop_ro; -- a room name is a key
  END IF;
END $$;

-- Down Migration
DROP INDEX drops.reports_person_once_idx;
ALTER TABLE drops.reports DROP COLUMN target_sub, DROP COLUMN target_name;
DROP TABLE drops.live_rules, drops.live_rooms, drops.live_guesses, drops.live_meetings;
DROP INDEX drops.live_connections_peer_idx;
ALTER TABLE drops.live_connections DROP COLUMN peer_id, DROP COLUMN seen_at;
