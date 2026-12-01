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
