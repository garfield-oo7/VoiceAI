CREATE TABLE `calls` (
	`id` text PRIMARY KEY NOT NULL,
	`user` text NOT NULL,
	`day` text NOT NULL,
	`paid_until` integer NOT NULL,
	`state` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `calls_state_paid_until` ON `calls` (`state`,`paid_until`);