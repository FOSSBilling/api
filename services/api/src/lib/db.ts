import { drizzle } from "drizzle-orm/d1";

export type ExtensionsDb = ReturnType<typeof getExtensionsDb>;
export type CentralAlertsDb = ReturnType<typeof getCentralAlertsDb>;

// DB_EXTENSIONS is shared by v1 (read-only) and v2 (owns writes/migrations,
// see src/services/extensions/v2/db/schema.ts for the full table set).
export function getExtensionsDb(d1: D1Database) {
  return drizzle(d1);
}

export function getCentralAlertsDb(d1: D1Database) {
  return drizzle(d1);
}
