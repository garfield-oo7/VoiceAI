import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const library = sqliteTable("library", {
  id: text("id").primaryKey(),
  createdAt: text("created_at").notNull(),
  source: text("source", { enum: ["phone", "xiao"] }).notNull(),
  kind: text("kind", { enum: ["look", "memory"] }).notNull(),
  label: text("label"),
  caption: text("caption"),
  prompt: text("prompt"),
}, (table) => [index("library_created_at_id").on(table.createdAt, table.id)]);

/** Unused: the open week's daily limits counted here until they were removed. Kept so no migration drops it. */
export const usage = sqliteTable("usage", {
  day: text("day").notNull(),
  who: text("who").notNull(),
  kind: text("kind").notNull(),
  used: integer("used").notNull().default(0),
}, (table) => [primaryKey({ columns: [table.day, table.who, table.kind] })]);

/** The Site's few switches, such as when OpenAI last said the spend limit was reached ("paused_at"). */
export const siteState = sqliteTable("site_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/**
 * Open-week voice calls: one row per Realtime call the worker opened. A call may run until `paid_until` (ms since
 * the epoch), capped by both the heartbeat lease and the last verified activity; past it, or once the week closes, the
 * worker hangs it up (site/worker/calls.ts).
 */
export const calls = sqliteTable("calls", {
  id: text("id").primaryKey(),
  user: text("user").notNull(),
  day: text("day").notNull(),
  paidUntil: integer("paid_until").notNull(),
  leaseUntil: integer("lease_until"),
  standbyUntil: integer("standby_until"),
  observerUntil: integer("observer_until").notNull().default(0),
  successorUntil: integer("successor_until").notNull().default(0),
  handoffReady: integer("handoff_ready").notNull().default(0),
  hangupClaimUntil: integer("hangup_claim_until").notNull().default(0),
  state: text("state", { enum: ["live", "ending", "ended"] }).notNull(),
}, (table) => [
  index("calls_state_paid_until").on(table.state, table.paidUntil),
  index("calls_state_hangup_claim_until").on(table.state, table.hangupClaimUntil),
]);
