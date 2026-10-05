DROP DATABASE IF EXISTS designer_fixture;
CREATE DATABASE designer_fixture;
CREATE TABLE designer_fixture.events
(
    `id` UInt64,
    `at` DateTime,
    `kind` LowCardinality(String) DEFAULT 'click' COMMENT 'Event kind',
    `payload` String CODEC(ZSTD(3)),
    `day` Date MATERIALIZED toDate(at),
    INDEX payload_tokens payload TYPE tokenbf_v1(512, 3, 0) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(at)
ORDER BY (id, at)
COMMENT 'Click stream';
CREATE TABLE designer_fixture.log_only (x UInt8) ENGINE = Log;
