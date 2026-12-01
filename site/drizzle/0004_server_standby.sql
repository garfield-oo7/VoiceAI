ALTER TABLE `calls` ADD `lease_until` integer;--> statement-breakpoint
ALTER TABLE `calls` ADD `standby_until` integer;--> statement-breakpoint
ALTER TABLE `calls` ADD `observer_until` integer DEFAULT 0 NOT NULL;