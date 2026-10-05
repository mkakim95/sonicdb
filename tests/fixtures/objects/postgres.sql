-- Disposable PostgreSQL fixture for database object discovery and actions.
-- Every name is unique to this fixture; the live runner provisions a fresh
-- server, and the first statements make a rerun against one idempotent.
DROP SCHEMA IF EXISTS object_fixture CASCADE;
DROP SCHEMA IF EXISTS "object ""odd"" fixture" CASCADE;
DROP SCHEMA IF EXISTS "ünï schéma" CASCADE;
DROP SCHEMA IF EXISTS object_replay CASCADE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'object_limited') THEN
    DROP OWNED BY object_limited;
  END IF;
END $$;
DROP ROLE IF EXISTS object_limited;
DROP ROLE IF EXISTS object_member;
DROP ROLE IF EXISTS object_group;
DROP SERVER IF EXISTS object_files CASCADE;

CREATE SCHEMA object_fixture;
CREATE SCHEMA "object ""odd"" fixture";
-- Unicode names are fixture data, not product copy.
CREATE SCHEMA "ünï schéma";
CREATE FUNCTION "ünï schéma"."fünc"(value integer) RETURNS integer
LANGUAGE sql IMMUTABLE AS 'SELECT value';
CREATE SEQUENCE "ünï schéma"."séq";

-- Overloads, named, variadic, array, OUT and argument-free routines.
CREATE FUNCTION object_fixture.lookup(value integer) RETURNS integer
LANGUAGE sql IMMUTABLE AS 'SELECT value';
CREATE FUNCTION object_fixture.lookup(value text) RETURNS text
LANGUAGE sql IMMUTABLE AS 'SELECT value';
CREATE FUNCTION object_fixture.variadic_sum(VARIADIC nums integer[]) RETURNS integer
LANGUAGE sql IMMUTABLE AS 'SELECT 0';
CREATE FUNCTION object_fixture.joined(items text[], separator text DEFAULT ',') RETURNS text
LANGUAGE sql IMMUTABLE AS 'SELECT array_to_string(items, separator)';
CREATE FUNCTION object_fixture.with_out(a integer, OUT b integer, OUT c text)
LANGUAGE sql AS 'SELECT a, a::text';
CREATE FUNCTION object_fixture.no_args() RETURNS integer
LANGUAGE sql IMMUTABLE AS 'SELECT 1';
CREATE FUNCTION "object ""odd"" fixture"."odd ""name"""(value integer) RETURNS integer
LANGUAGE sql IMMUTABLE AS 'SELECT value';
CREATE PROCEDURE object_fixture.touch(IN id bigint, INOUT note text)
LANGUAGE plpgsql AS $$ BEGIN note := note || id::text; END $$;

CREATE TYPE object_fixture.state AS ENUM ('new', 'ready', 'done');
CREATE DOMAIN object_fixture.positive_id AS bigint CHECK (VALUE > 0);
CREATE SEQUENCE object_fixture.ticket AS bigint START WITH 17 CACHE 3;
CREATE TYPE object_fixture.point_pair AS (x integer, y integer);
CREATE TYPE object_fixture.int_span AS RANGE (subtype = integer);
CREATE TYPE object_fixture.labelled AS (name text COLLATE "C", amount numeric(10,2));

CREATE TABLE object_fixture.tickets (
  id bigint GENERATED ALWAYS AS IDENTITY,
  quantity integer NOT NULL DEFAULT 1,
  status object_fixture.state NOT NULL DEFAULT 'new',
  CONSTRAINT tickets_pkey PRIMARY KEY (id),
  CONSTRAINT tickets_quantity_positive CHECK (quantity > 0)
);
CREATE INDEX tickets_status_idx ON object_fixture.tickets (status);
CREATE FUNCTION object_fixture.validate_ticket() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER validate_ticket BEFORE INSERT OR UPDATE ON object_fixture.tickets
FOR EACH ROW EXECUTE FUNCTION object_fixture.validate_ticket();
CREATE MATERIALIZED VIEW object_fixture.ticket_summary AS
SELECT status, count(*) AS total FROM object_fixture.tickets GROUP BY status;

CREATE EXTENSION IF NOT EXISTS file_fdw;
CREATE SERVER object_files FOREIGN DATA WRAPPER file_fdw;
CREATE FOREIGN TABLE object_fixture.remote_rows (id integer, label text)
SERVER object_files OPTIONS (filename '/dev/null', format 'csv');

CREATE ROLE object_group NOLOGIN;
CREATE ROLE object_member LOGIN PASSWORD 'sonicdb-test-only';
GRANT object_group TO object_member WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;

-- A reader that may enter the schema and use only some of its objects.
CREATE ROLE object_limited LOGIN PASSWORD 'sonicdb-test-only';
GRANT USAGE ON SCHEMA object_fixture TO object_limited;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA object_fixture FROM PUBLIC;
GRANT EXECUTE ON FUNCTION object_fixture.lookup(integer) TO object_limited;
REVOKE USAGE ON TYPE object_fixture.state, object_fixture.int_span FROM PUBLIC;
REVOKE USAGE ON DOMAIN object_fixture.positive_id FROM PUBLIC;
GRANT USAGE ON TYPE object_fixture.state TO object_limited;
GRANT USAGE ON SEQUENCE object_fixture.ticket TO object_limited;
GRANT SELECT (id) ON object_fixture.tickets TO object_limited;
