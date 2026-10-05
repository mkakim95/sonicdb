-- Disposable ClickHouse fixture for database object discovery and actions.
-- Statements end with a semicolon at the end of a line; the live tests send
-- them one at a time. Configuration-managed objects (an executable function,
-- a file dictionary and a file user) are installed by the live runner.
DROP DATABASE IF EXISTS object_probe;
DROP FUNCTION IF EXISTS object_lookup;
DROP USER IF EXISTS object_user;
DROP ROLE IF EXISTS object_reader;
DROP TABLE IF EXISTS default.object_dictionary_table;
DROP DICTIONARY IF EXISTS default.object_dictionary;
CREATE DATABASE object_probe;
CREATE FUNCTION object_lookup AS (value) -> value + 1;
CREATE ROLE object_reader;
CREATE USER object_user IDENTIFIED WITH sha256_password BY 'fixture-only';
GRANT object_reader TO object_user;
CREATE TABLE IF NOT EXISTS default.object_source (id UInt64, label String) ENGINE = Memory;
CREATE DICTIONARY default.object_dictionary (id UInt64, label String) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'default' TABLE 'object_source' USER 'sonicdb' PASSWORD 'sonicdb-test-only')) LAYOUT(FLAT()) LIFETIME(0);
CREATE TABLE default.object_dictionary_table (id UInt64, label String) ENGINE = Dictionary('default.object_dictionary');
CREATE TABLE object_probe.events (id UInt64, label String) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW object_probe.event_totals ENGINE = MergeTree ORDER BY id AS SELECT id, count() AS total FROM object_probe.events GROUP BY id;
