/**
 * Migration 009: Smart Wallet metadata columns
 *
 * Adds category and type columns to smart_wallets table.
 * - category: "alpha" | "kol" | "holder" | "dev"
 * - type:     "lp" | "holder"
 */

import { tableHasColumn } from "../src/core/db.js";

export function migrate(db) {
  const swColumns = [
    { name: "category", sql: `ALTER TABLE smart_wallets ADD COLUMN category TEXT DEFAULT 'alpha' CHECK (category IN ('alpha','kol','holder','dev'))` },
    { name: "type",     sql: `ALTER TABLE smart_wallets ADD COLUMN type TEXT DEFAULT 'lp'   CHECK (type IN ('lp','holder'))` },
  ];

  for (const col of swColumns) {
    if (!tableHasColumn(db, "smart_wallets", col.name)) {
      db.exec(col.sql);
    }
  }
}