-- Up Migration
-- Database "campus_drop": stored drops (metadata, limits, reports, audit) and the live-drop connection log.
-- File contents are NOT here: they are in the bucket "drops"; a row keeps key, size and checksum.
-- user_sub columns hold the login server's user id as text (the stand-in login lets testers type any name). No foreign keys to other databases.

CREATE SCHEMA drops;
CREATE SCHEMA ops;

-- Grants are skipped where a role does not exist (the test database runs everything as one user).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'campus_drop_app') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA drops, ops TO campus_drop_app';
    ALTER DEFAULT PRIVILEGES IN SCHEMA drops GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO campus_drop_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA drops GRANT USAGE, SELECT ON SEQUENCES TO campus_drop_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'campus_drop_ro') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA drops TO campus_drop_ro';
    ALTER DEFAULT PRIVILEGES IN SCHEMA drops GRANT SELECT ON TABLES TO campus_drop_ro;
  END IF;
END $$;

CREATE FUNCTION ops.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

-- Login sessions. The cookie holds a random id; only its SHA-256 is stored. email is set ONLY when the issuer says it is verified:
-- drops for named people are matched by it.
CREATE TABLE drops.sessions (
  id_hash      text PRIMARY KEY,
  user_sub     text NOT NULL,
  email        text,
  display_name text NOT NULL,
  roles        text[] NOT NULL DEFAULT '{}',
  mfa          boolean NOT NULL DEFAULT false,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_expires_idx ON drops.sessions (expires_at);
CREATE INDEX sessions_user_idx ON drops.sessions (user_sub);
CREATE TRIGGER sessions_set_updated_at BEFORE UPDATE ON drops.sessions FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- uploading -> scanning -> ready -> expired | deleted | blocked. Also: cancelled (upload never finished), infected (refused by the scanner).
-- A blocked drop can go back to ready until its files are purged.
CREATE TABLE drops.drops (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_sub     text NOT NULL,
  sender_name    text NOT NULL,
  sender_email   text,
  message        text NOT NULL DEFAULT '' CHECK (length(message) <= 500),
  audience       text NOT NULL CHECK (audience IN ('people', 'link')),
  link_key       text CHECK ((audience = 'link') = (link_key IS NOT NULL)),
  status         text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'scanning', 'ready', 'infected', 'blocked', 'deleted', 'expired', 'cancelled')),
  status_reason  text,
  blocked_from   text,
  expires_at     timestamptz NOT NULL,
  ready_at       timestamptz,
  ended_at       timestamptz,
  last_upload_at timestamptz NOT NULL DEFAULT now(),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drops_sender_idx ON drops.drops (sender_sub, created_at DESC);
CREATE INDEX drops_status_idx ON drops.drops (status, expires_at);
CREATE TRIGGER drops_set_updated_at BEFORE UPDATE ON drops.drops FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- purged_at = the object was really removed from storage. Until then its size counts against every limit.
CREATE TABLE drops.files (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drop_id      uuid NOT NULL REFERENCES drops.drops ON DELETE CASCADE,
  position     smallint NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  size         bigint NOT NULL CHECK (size > 0),
  modified_ms  bigint,
  day_bytes    bigint NOT NULL,
  s3_key       text NOT NULL UNIQUE,
  upload_id    text,
  status       text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'uploaded', 'clean', 'infected')),
  sha256       text,
  scan_note    text,
  scan_tries   int NOT NULL DEFAULT 0,
  next_scan_at timestamptz NOT NULL DEFAULT now(),
  purged_at    timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (drop_id, position)
);
CREATE INDEX files_scan_idx ON drops.files (next_scan_at) WHERE status = 'uploaded';
CREATE INDEX files_stored_idx ON drops.files (drop_id) WHERE purged_at IS NULL;
CREATE INDEX files_sha_idx ON drops.files (sha256);
CREATE TRIGGER files_set_updated_at BEFORE UPDATE ON drops.files FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Who may open a drop besides its sender. 'named': the sender typed the address; user_sub is filled when that person first signs in.
-- 'link': the person opened the link while signed in.
CREATE TABLE drops.access (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drop_id         uuid NOT NULL REFERENCES drops.drops ON DELETE CASCADE,
  via             text NOT NULL CHECK (via IN ('named', 'link')),
  email           text,
  user_sub        text,
  user_name       text,
  first_opened_at timestamptz,
  downloads       int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR user_sub IS NOT NULL),
  UNIQUE (drop_id, email),
  UNIQUE (drop_id, user_sub)
);
CREATE INDEX access_user_idx ON drops.access (user_sub);
CREATE INDEX access_email_idx ON drops.access (email) WHERE user_sub IS NULL;
CREATE TRIGGER access_set_updated_at BEFORE UPDATE ON drops.access FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- A report is about a stored drop (drop_id) or about a live drop (kind live: nothing is stored, the reporter describes it).
CREATE TABLE drops.reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('stored', 'live')),
  drop_id       uuid REFERENCES drops.drops ON DELETE CASCADE,
  reporter_sub  text NOT NULL,
  reporter_name text NOT NULL,
  reason        text NOT NULL CHECK (reason IN ('illegal', 'copyright', 'harassment', 'malware', 'other')),
  details       text NOT NULL DEFAULT '' CHECK (length(details) <= 1000),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'handled', 'dismissed')),
  handled_by    text,
  handled_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'stored') = (drop_id IS NOT NULL))
);
CREATE UNIQUE INDEX reports_once_idx ON drops.reports (drop_id, reporter_sub) WHERE status = 'open' AND drop_id IS NOT NULL;
CREATE INDEX reports_open_idx ON drops.reports (created_at) WHERE status = 'open';
CREATE TRIGGER reports_set_updated_at BEFORE UPDATE ON drops.reports FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- A person who may not send: stored drops, live drops, or both. until NULL = until lifted.
CREATE TABLE drops.sanctions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_sub   text NOT NULL,
  user_name  text NOT NULL,
  scope      text NOT NULL CHECK (scope IN ('stored', 'live', 'all')),
  reason     text NOT NULL,
  until      timestamptz,
  created_by text NOT NULL,
  lifted_at  timestamptz,
  lifted_by  text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sanctions_user_idx ON drops.sanctions (user_sub) WHERE lifted_at IS NULL;
CREATE TRIGGER sanctions_set_updated_at BEFORE UPDATE ON drops.sanctions FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- A higher storage limit for one person.
CREATE TABLE drops.quotas (
  user_sub   text PRIMARY KEY,
  bytes      bigint NOT NULL CHECK (bytes > 0),
  granted_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER quotas_set_updated_at BEFORE UPDATE ON drops.quotas FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- The switches that turn a part of the service off at once.
CREATE TABLE drops.switches (
  name       text PRIMARY KEY CHECK (name IN ('live', 'uploads', 'downloads')),
  enabled    boolean NOT NULL DEFAULT true,
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO drops.switches (name) VALUES ('live'), ('uploads'), ('downloads');
CREATE TRIGGER switches_set_updated_at BEFORE UPDATE ON drops.switches FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Live drop: who was connected and when. NEVER file names, contents, addresses or who sent to whom. Kept 30 days.
-- disconnected_at stays NULL when the service stopped before the person left.
CREATE TABLE drops.live_connections (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_sub        text NOT NULL,
  user_name       text NOT NULL,
  disconnected_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX live_connections_created_idx ON drops.live_connections (created_at);
CREATE INDEX live_connections_user_idx ON drops.live_connections (user_sub, created_at DESC);
CREATE TRIGGER live_connections_set_updated_at BEFORE UPDATE ON drops.live_connections FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- The log that answers a complaint: append-only for the app. drop_id and file details are copied, so the entry survives the drop.
CREATE TABLE drops.audit (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_sub  text NOT NULL,
  actor_name text NOT NULL,
  action     text NOT NULL,
  drop_id    uuid,
  target_sub text,
  file_name  text,
  file_size  bigint,
  sha256     text,
  details    jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_drop_idx ON drops.audit (drop_id, id);
CREATE INDEX audit_sha_idx ON drops.audit (sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX audit_actor_idx ON drops.audit (actor_sub, id DESC);
CREATE INDEX audit_created_idx ON drops.audit (created_at);

CREATE FUNCTION ops.audit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.created_at < now() - interval '89 days' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'drops.audit is append-only';
END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON drops.audit FOR EACH ROW EXECUTE FUNCTION ops.audit_guard();

-- The app may not delete log entries itself; this function removes only entries older than 90 days.
CREATE FUNCTION ops.purge_audit() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH d AS (DELETE FROM drops.audit WHERE created_at < now() - interval '90 days' RETURNING 1) SELECT count(*) FROM d;
$$;
REVOKE ALL ON FUNCTION ops.purge_audit() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'campus_drop_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON drops.audit FROM campus_drop_app;
    GRANT EXECUTE ON FUNCTION ops.purge_audit() TO campus_drop_app;
  END IF;
  -- secrets of sessions and links are not for the read-only role
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'campus_drop_ro') THEN
    REVOKE ALL ON drops.sessions, drops.drops FROM campus_drop_ro;
    GRANT SELECT (id, sender_sub, sender_name, audience, status, status_reason, expires_at, ready_at, ended_at, created_at, updated_at) ON drops.drops TO campus_drop_ro;
  END IF;
END $$;

-- Down Migration
DROP SCHEMA drops CASCADE;
DROP SCHEMA ops CASCADE;
