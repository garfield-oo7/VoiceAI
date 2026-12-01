ALTER TABLE `calls` ADD `successor_until` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `calls` ADD `handoff_ready` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `calls_state_hangup_claim_until` ON `calls` (`state`,`hangup_claim_until`);