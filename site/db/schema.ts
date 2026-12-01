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

/** Open-week usage: what each ChatGPT user (and "*", everyone) used of each allowance on each Singapore day. */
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
 * the epoch), which only grows as its voice time is charged; past it, or once the week closes, the worker hangs it up.
 */
export const calls = sqliteTable("calls", {
  id: text("id").primaryKey(),
  user: text("user").notNull(),
  day: text("day").notNull(),
  paidUntil: integer("paid_until").notNull(),
  state: text("state", { enum: ["live", "ended"] }).notNull(),
}, (table) => [index("calls_state_paid_until").on(table.state, table.paidUntil)]);
