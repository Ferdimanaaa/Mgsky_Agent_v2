/**
 * Daily Portfolio + Market Snapshot — captures portfolio state and market regime.
 *
 * Stores daily snapshots in `daily_snapshots` table. Referenced by threshold evolver
 * and daily-tracker for regime-aware adjustments.
 *
 * NOTE: Macro prices (SOL/BTC/ETH) were in migration 009 — removed per user request.
 */

import { getDB } from "./db.js";
import { getMyPositions } from "../integrations/meteora.js";
import { getWalletBalances } from "../integrations/helius.js";
import { log } from "./logger.js";

const TZ = "Asia/Jakarta";

export function toJakartaDate() {
  return new Date().toLocaleString("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
    .replace(/\//g, "-");
}

export async function captureDailySnapshot() {
  const db = getDB();
  const today = toJakartaDate();

  const existing = db.prepare("SELECT id FROM daily_snapshots WHERE snapshot_date = ?").get(today);
  if (existing) {
    log("debug", "snapshot", `Daily snapshot for ${today} already exists`);
    return;
  }

  // Fetch portfolio + balance data in parallel
  const [positions, balance] = await Promise.all([
    getMyPositions({ force: true }).catch(() => null),
    getWalletBalances().catch(() => null),
  ]);

  const open     = (positions?.positions || []).filter(p => !p.closed);
  const realized = positions?.total_pnl_realized ?? 0;
  const unrealized = open.reduce((s, p) => s + (p.unrealized_pnl ?? 0), 0);

  db.prepare(`
    INSERT INTO daily_snapshots (snapshot_date, total_positions, open_positions, realized_pnl_usd, unrealized_pnl_usd, sol_balance, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    today,
    (positions?.positions || []).length,
    open.length,
    realized,
    unrealized,
    balance?.sol ?? 0,
    Date.now()
  );

  log(
    "info", "snapshot",
    `Daily snapshot ${today}: ${open.length} open, realized $${realized.toFixed(2)}, ` +
    `unrealized $${unrealized.toFixed(2)}, SOL balance ${balance?.sol ?? 0}`
  );
}

/**
 * Get the most recent daily snapshot from DB.
 */
export function getLatestSnapshot() {
  const db = getDB();
  return db.prepare("SELECT * FROM daily_snapshots ORDER BY id DESC LIMIT 1").get() || null;
}

/**
 * Get snapshots for a date range.
 * @param {string} fromDate — YYYY-MM-DD
 * @param {string} toDate   — YYYY-MM-DD
 */
export function getSnapshotRange(fromDate, toDate) {
  const db = getDB();
  return db.prepare(
    "SELECT * FROM daily_snapshots WHERE snapshot_date >= ? AND snapshot_date <= ? ORDER BY snapshot_date ASC"
  ).all(fromDate, toDate);
}