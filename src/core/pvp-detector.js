/**
 * PVP Rival Detector — detects if a token has competing pools on Meteora.
 *
 * When a token trades on multiple DLMM pools simultaneously, LPs compete for
 * the same fee stream. This module detects rival pools so the agent can
 * deprioritize or skip tokens with active PVP competition.
 *
 * Adapted from dlmm-auto tools/screening.js PVP logic.
 */

import { log } from "./logger.js";
import { getDB } from "./db.js";

const DATAPI_JUP   = process.env.JUPITER_DATAPI_BASE_URL || "https://datapi.jup.ag/v1";
const METEORA_DLMM = "https://dlmm.datapi.meteora.ag";

// Config — can be overridden via config.screening.pvp*
const PVP_SHORTLIST_LIMIT = 2;
const PVP_RIVAL_LIMIT     = 2;
const PVP_MIN_ACTIVE_TVL  = 5_000;
const PVP_MIN_HOLDERS     = 500;
const PVP_MIN_FEES_SOL    = 30;

// Cache rival lookups for 5 minutes
const _rivalCache = new Map(); // mint → { at: number, pools: RivalPool[] }
const CACHE_TTL_MS = 5 * 60 * 1000;

// ─── Types ──────────────────────────────────────────────────────────

/**
 * @typedef {Object} RivalPool
 * @property {string} address
 * @property {string} name
 * @property {string} symbol
 * @property {number} tvl
 * @property {number} holders
 * @property {number} fees_sol
 */

/**
 * @typedef {Object} PvpResult
 * @property {boolean} is_pvp
 * @property {string}  risk          — "none" | "low" | "high"
 * @property {string}  symbol
 * @property {RivalPool|null} rival  — best rival pool
 */

// ─── Helpers ─────────────────────────────────────────────────────────

function round(n) {
  return n != null ? Math.round(n) : null;
}

function normalizeSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase();
}

// ─── Asset Search ────────────────────────────────────────────────────

/**
 * Search Jupiter datapi for assets matching a symbol.
 * Returns array of assets (different mints with same symbol).
 */
async function searchAssetsBySymbol(symbol) {
  const url = `${DATAPI_JUP}/assets/search?query=${encodeURIComponent(symbol)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`assets/search ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [data];
}

// ─── Rival Pool Search ───────────────────────────────────────────────

/**
 * Find the best rival DLMM pool for a given mint.
 * Looks for pools where the same token trades against a different quote token
 * (usually SOL or USDC) with sufficient TVL and activity.
 */
async function findRivalPool(mint) {
  const url = `${METEORA_DLMM}/pools?query=${encodeURIComponent(mint)}` +
    `&sort_by=${encodeURIComponent("tvl:desc")}` +
    `&filter_by=${encodeURIComponent(`tvl>${PVP_MIN_ACTIVE_TVL}`)}`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`rival pool search ${res.status}`);
  const data = await res.json();
  const pools = Array.isArray(data?.data) ? data.data : [];

  // Find pool with this mint as either token_x or token_y
  return (
    pools.find((p) => p?.token_x?.address === mint || p?.token_y?.address === mint) || null
  );
}

// ─── Core PVP Detection ─────────────────────────────────────────────

/**
 * Score a candidate pool — higher score = better candidate.
 * Used to pick top-N candidates for PVP enrichment.
 */
function scorePool(pool) {
  const feeTvl   = Number(pool.fee_active_tvl_ratio || 0);
  const organic  = Number(pool.organic_score || 0);
  const volume   = Number(pool.volume_window || 0);
  const holders  = Number(pool.holders || 0);
  return feeTvl * 1000 + organic * 10 + volume / 100 + holders / 100;
}

/**
 * Enrich a list of pools with PVP risk data.
 * Only checks the top-N candidates to avoid hammering APIs.
 *
 * @param {Array<{pool: string, base: {symbol?: string, mint?: string}, ...}[]} pools
 * @returns {Promise<Array<PvpResult>>} — pvp results in same order as input pools
 */
export async function enrichPvpRisk(pools) {
  if (!pools || pools.length === 0) return [];

  // Pick top candidates for PVP check
  const shortlist = [...pools]
    .sort((a, b) => scorePool(b) - scorePool(a))
    .slice(0, PVP_SHORTLIST_LIMIT);

  const symbolCache = new Map();
  const results = new Array(pools.length).fill(null).map(() => ({
    is_pvp: false,
    risk: "none",
    symbol: null,
    rival: null,
  }));

  await Promise.all(
    shortlist.map(async (pool, idx) => {
      const poolIdx = pools.indexOf(pool); // find original index
      const symbol  = normalizeSymbol(pool.base?.symbol);
      const ownMint = pool.base?.mint;

      if (!symbol || !ownMint) return;

      // 1. Search for same-symbol assets (different mints)
      let assets = symbolCache.get(symbol);
      if (!assets) {
        assets = await searchAssetsBySymbol(symbol).catch(() => []);
        symbolCache.set(symbol, assets);
      }

      // 2. Find rival assets — different mint, same symbol, high liquidity
      const rivalAssets = assets
        .filter(
          (asset) =>
            normalizeSymbol(asset?.symbol) === symbol &&
            asset?.id &&
            asset.id !== ownMint &&
            Number(asset?.holderCount || 0) >= PVP_MIN_HOLDERS &&
            Number(asset?.fees || 0) >= PVP_MIN_FEES_SOL
        )
        .sort((a, b) => Number(b?.liquidity || 0) - Number(a?.liquidity || 0))
        .slice(0, PVP_RIVAL_LIMIT);

      for (const rival of rivalAssets) {
        const rivalPool = await findRivalPool(rival.id).catch(() => null);
        if (!rivalPool) continue;

        const rivalHolders = Number(rival?.holderCount || 0);
        const rivalFees    = Number(rival?.fees || 0);

        if (rivalHolders < PVP_MIN_HOLDERS || rivalFees < PVP_MIN_FEES_SOL) continue;

        const result = {
          is_pvp: true,
          risk: "high",
          symbol: pool.base?.symbol || symbol,
          rival: {
            address:   rivalPool.address,
            name:       rivalPool.name || symbol,
            symbol:     rival?.symbol || symbol,
            tvl:        round(Number(rivalPool.tvl || 0)),
            holders:    rivalHolders,
            fees_sol:   round(rivalFees * 100) / 100,
          },
        };

        log(
          "screening",
          `PVP guard: ${symbol} has rival pool ${rivalPool.address?.slice(0, 8)} ` +
            `(TVL=$${result.rival.tvl}, holders=${rivalHolders}, fees=${result.rival.fees_sol}SOL)`
        );

        if (poolIdx >= 0) results[poolIdx] = result;
        break; // only take first qualifying rival
      }
    })
  );

  return results;
}

/**
 * Standalone PVP check for a single mint.
 * Uses cache to avoid repeated lookups.
 *
 * @param {string} mint
 * @param {string} [symbol]
 * @returns {Promise<PvpResult>}
 */
export async function checkPvpRival(mint, symbol) {
  const cached = _rivalCache.get(mint);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.result;
  }

  const result = {
    is_pvp: false,
    risk: "none",
    symbol: symbol || null,
    rival: null,
  };

  try {
    const querySymbol = symbol || mint; // use mint if no symbol
    const assets = await searchAssetsBySymbol(querySymbol).catch(() => []);

    const rivalAssets = assets
      .filter(
        (a) =>
          a?.id &&
          a.id !== mint &&
          normalizeSymbol(a?.symbol || "") === normalizeSymbol(querySymbol) &&
          Number(a?.holderCount || 0) >= PVP_MIN_HOLDERS &&
          Number(a?.fees || 0) >= PVP_MIN_FEES_SOL
      )
      .sort((a, b) => Number(b?.liquidity || 0) - Number(a?.liquidity || 0))
      .slice(0, 1);

    if (rivalAssets.length === 0) {
      _rivalCache.set(mint, { at: Date.now(), result });
      return result;
    }

    const rivalPool = await findRivalPool(rivalAssets[0].id).catch(() => null);
    if (!rivalPool) {
      _rivalCache.set(mint, { at: Date.now(), result });
      return result;
    }

    result.is_pvp = true;
    result.risk   = "high";
    result.symbol = normalizeSymbol(querySymbol);
    result.rival  = {
      address: rivalPool.address,
      name:    rivalPool.name || querySymbol,
      symbol:  rivalAssets[0].symbol || querySymbol,
      tvl:     round(Number(rivalPool.tvl || 0)),
      holders: Number(rivalAssets[0].holderCount || 0),
      fees_sol: round(Number(rivalAssets[0].fees || 0) * 100) / 100,
    };

    log("screening", `PVP detected for ${result.symbol}: rival=${rivalPool.address?.slice(0, 8)}`);
  } catch (err) {
    log("warn", "pvp", `PVP check failed for ${mint}: ${err.message}`);
  }

  _rivalCache.set(mint, { at: Date.now(), result });
  return result;
}

/**
 * Record a PVP pool deploy in the DB so toxic-pool-filter can learn from it.
 * Called when a deploy lands on a known PVP pool.
 */
export function recordPvpDeploy(pool_address, base_mint, pnl_pct) {
  const db = getDB();
  db.prepare(`
    INSERT INTO pool_deploys (pool_address, base_mint, pnl_pct, deployed_at)
    VALUES (?, ?, ?, ?)
  `).run(pool_address, base_mint, pnl_pct, new Date().toISOString());
}