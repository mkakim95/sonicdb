ALTER TABLE `designer_fixture`.`events` DROP INDEX `payload_tokens`;
ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `kind` TO `event_kind`;
ALTER TABLE `designer_fixture`.`events` ADD COLUMN `user_agent` String AFTER `payload`;
ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `event_kind` LowCardinality(String) DEFAULT 'view';
ALTER TABLE `designer_fixture`.`events` COMMENT COLUMN `event_kind` 'Event kind';
ALTER TABLE `designer_fixture`.`events` ADD INDEX `kind_set` event_kind TYPE set(100) GRANULARITY 2;
ALTER TABLE `designer_fixture`.`events` MODIFY COMMENT 'Click stream v2';
