CREATE TABLE `designer_fixture`.`sessions`
(
    `id` UInt64,
    `started` DateTime,
    `login` String DEFAULT '' COMMENT 'Login name',
    INDEX `login_bloom` login TYPE bloom_filter GRANULARITY 1
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(started)
ORDER BY (id, started)
SETTINGS index_granularity = 8192
COMMENT 'Sessions';
