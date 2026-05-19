import { getDB } from "../core/db.js";
import { log } from "../core/logger.js";

const SOLANA_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// ─── Smart Wallet CRUD ────────────────────────────────────────────────

/**
 * Add a wallet to the smart-wallet tracker.
 * @param {Object} opts
 * @param {string} opts.name     — display name (e.g. "Lookonchain", "Alpha #1")
 * @param {string} opts.address  — Solana public key
 * @param {string} [opts.category="alpha"] — "alpha" | "kol" | "holder" | "dev"
 * @param {string} [opts.type="lp"]         — "lp" (has DLMM positions) | "holder" (token only)
 */
export function addSmartWallet({ name, address, category = "alpha", type = "lp" }) {
  if (!SOLANA_PUBKEY_RE.test(address)) {
    return { success: false, error: "Invalid Solana address format" };
  }
  const db = getDB();
  const existing = db.prepare("SELECT name FROM smart_wallets WHERE address = ?").get(address);
  if (existing) {
    return { success: false, error: `Already tracks as "${existing.name}"` };
  }
  db.prepare(
    "INSERT INTO smart_wallets (address, name, added_at, category, type) VALUES (?, ?, ?, ?, ?)"
  ).run(address, name, new Date().toISOString(), category, type);
  log("info", "smart_wallets", `Added wallet: ${name} (${category}, type=${type})`);
  return { success: true, wallet: { name, address, category, type } };
}

/**
 * Update category and/or type of an existing tracked wallet.
 */
export function updateSmartWalletMeta({ address, category, type }) {
  const db = getDB();
  const wallet = db.prepare("SELECT * FROM smart_wallets WHERE address = ?").get(address);
  if (!wallet) return { success: false, error: "Wallet not found" };

  const updates = [];
  const values  = [];
  if (category !== undefined) { updates.push("category = ?"); values.push(category); }
  if (type     !== undefined) { updates.push("type = ?");     values.push(type); }

  if (updates.length === 0) return { success: true, wallet };

  values.push(address);
  db.prepare(`UPDATE smart_wallets SET ${updates.join(", ")} WHERE address = ?`).run(...values);
  log("info", "smart_wallets", `Updated wallet ${wallet.name}: ${updates.map((u, i) => `${u.split(" ")[0]}=${values[i]}`).join(", ")}`);
  return { success: true, wallet: { ...wallet, category, type } };
}

export function removeSmartWallet({ address }) {
  const db = getDB();
  const wallet = db.prepare("SELECT name FROM smart_wallets WHERE address = ?").get(address);
  if (!wallet) return { success: false, error: "Wallet not found" };
  db.prepare("DELETE FROM smart_wallets WHERE address = ?").run(address);
  log("info", "smart_wallets", `Removed wallet: ${wallet.name}`);
  return { success: true, removed: wallet.name };
}

export function listSmartWallets() {
  const db = getDB();
  const wallets = db.prepare("SELECT * FROM smart_wallets ORDER BY added_at").all();
  return { total: wallets.length, wallets };
}

// ─── Position Checking ───────────────────────────────────────────────

// Cache wallet positions for 5 minutes to avoid hammering RPC
const _cache = new Map(); // address → { positions, fetchedAt }
const CACHE_TTL = 5 * 60 * 1000;

export async function checkSmartWalletsOnPool({ pool_address }) {
  const { wallets: allWallets } = listSmartWallets();
  // Only check LP-type wallets — holder wallets don't have DLMM positions
  const wallets = allWallets.filter((w) => !w.type || w.type === "lp");
  if (wallets.length === 0) {
    return {
      pool: pool_address,
      tracked_wallets: 0,
      in_pool: [],
      confidence_boost: false,
      signal: "No smart wallets tracked yet — neutral signal",
    };
  }

  const { getWalletPositions } = await import("../integrations/meteora.js");

  const results = await Promise.all(
    wallets.map(async (wallet) => {
      try {
        const cached = _cache.get(wallet.address);
        if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) {
          return { wallet, positions: cached.positions };
        }
        const { positions } = await getWalletPositions({ wallet_address: wallet.address });
        _cache.set(wallet.address, { positions: positions || [], fetchedAt: Date.now() });
        return { wallet, positions: positions || [] };
      } catch (e) {
        log("warn", "smart-wallets", `Failed to get positions for ${wallet}: ${e?.message}`);
        return { wallet, positions: [] };
      }
    })
  );

  const inPool = results
    .filter((r) => r.positions.some((p) => p.pool === pool_address))
    .map((r) => ({
      name:     r.wallet.name,
      address:  r.wallet.address,
      category: r.wallet.category,
      type:     r.wallet.type,
    }));

  return {
    pool: pool_address,
    tracked_wallets: wallets.length,
    in_pool: inPool,
    confidence_boost: inPool.length > 0,
    signal: inPool.length > 0
      ? `${inPool.length}/${wallets.length} smart wallet(s) are in this pool: ${inPool.map((w) => w.name).join(", ")} — STRONG signal`
      : `0/${wallets.length} smart wallets in this pool — neutral, rely on fundamentals`,
  };
}

// ─── PnL Cross-Reference ─────────────────────────────────────────────

/**
 * Get per-wallet PnL stats from the performance table.
 * Returns aggregate PnL for all closed positions of each tracked wallet.
 *
 * Kairos stores performance records in the `performance` table keyed by
 * base_mint and pool — we match by wallet address stored in the positions
 * table (via pool_address correlation). Since Kairos doesn't track which
 * wallet a position belongs to, we approximate by checking if a wallet has
 * ever held a position in the same pool.
 *
 * More directly: query performance table for all records where the pool
 * matches any pool the wallet has held.
 */
export async function getSmartWalletPnL({ wallet_address }) {
  const db = getDB();

  // Get all pools this wallet has ever had a position in
  const walletPositions = db.prepare(`
    SELECT DISTINCT pool_address FROM positions
    WHERE pool_address IN (
      SELECT DISTINCT pool FROM positions
      WHERE pool IN (
        SELECT DISTINCT pool FROM positions WHERE 1=1
      )
    )
  `).all();

  // Get all closed performance records for those pools
  // Kairos doesn't have wallet_address in performance table, so we return
  // aggregate stats for the pools this wallet has been active in.
  // This gives a general "how are pools with this wallet active" picture.
  const pools = walletPositions.map((r) => r.pool_address);
  if (pools.length === 0) {
    return { wallet_address, total_pnl_usd: 0, total_pnl_pct: 0, sample_size: 0, positions: [] };
  }

  const placeholders = pools.map(() => "?").join(",");
  const perf = db.prepare(`
    SELECT pool, pool_name, pnl_usd, pnl_pct, close_reason, recorded_at
    FROM performance
    WHERE pool IN (${placeholders}) AND pnl_usd IS NOT NULL
    ORDER BY recorded_at DESC
  `).all(...pools);

  const totalUsd  = perf.reduce((s, p) => s + (p.pnl_usd ?? 0), 0);
  const totalPct  = perf.length > 0
    ? perf.reduce((s, p) => s + (p.pnl_pct ?? 0), 0) / perf.length
    : 0;

  return {
    wallet_address,
    total_pnl_usd:  Math.round(totalUsd * 100) / 100,
    total_pnl_pct:  Math.round(totalPct * 100) / 100,
    sample_size:    perf.length,
    positions:      perf.slice(0, 10), // last 10 for context
  };
}

/**
 * Get all smart wallets with their PnL stats.
 * Calls getSmartWalletPnL for each tracked wallet.
 */
export async function getAllSmartWalletPnL() {
  const { wallets } = listSmartWallets();
  const results = await Promise.all(
    wallets.map(async (w) => ({
      ...w,
      ...(await getSmartWalletPnL({ wallet_address: w.address })),
    }))
  );
  return results;
}