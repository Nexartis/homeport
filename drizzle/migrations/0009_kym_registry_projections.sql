-- A withdrawal can precede delivery or outlive the indexed row. No cascading FK.
CREATE TABLE `kym_registry_projections` (
  `agent_id` text PRIMARY KEY NOT NULL,
  `environment` text NOT NULL,
  `owner_digest` text NOT NULL,
  `card_digest` text NOT NULL,
  `created_at` integer DEFAULT (unixepoch()) NOT NULL,
  `withdrawn_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_kym_projection_card` ON `kym_registry_projections` (`card_digest`);
