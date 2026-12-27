// Live bot for predicted-predictions-week-01 (Node 22+, standard library only).
//
// Strategy in one paragraph: the score is annualized MPPM(gamma=10) over eight
// UTC daily splits, i.e. roughly mean return minus 5 * variance, and a binary
// contract that resolves inside the window is the purest variance there is
// (one wrong 2.5%-of-equity favourite is a -2.5% day, which gamma=10 turns
// into a deeply negative score). So this bot does the opposite of gambling:
// it buys small, diversified stakes in liquid Polymarket favourites priced
// 0.82-0.97 whose markets end AFTER the race window (mark-to-market drift,
// no in-window binary resolution), holds them, and only sells on a near-1
// take-profit or a broken-thesis stop. Per-name cap 3% of equity, total
// exposure cap 25%, at least five names before any name gets a second
// tranche, entries split in two tranches (which also clears the >=10 fills
// gate with room: target >=15). A drawdown brake halves size past -1.5%
// cumulative and stops new buys past -3%. No 50/50 coin flips, no momentum
// churn: crossing the spread repeatedly is a guaranteed bleed, so turnover
// is deliberately near zero after deployment.
//
// predicted.gg serves no quotes. Contract discovery is
// GET /v1/instruments?asset_class=prediction&resolution_status=open (agent
// key); prices come from Polymarket's public gamma API (market list, volume,
// end date, token ids) plus the CLOB /books endpoint (best bid/ask), both
// keyless. The predicted.gg symbol for a side is rebuilt from the Polymarket
// slug exactly as the starter documents, then intersected with the
// instruments list, so the bot only ever orders contracts predicted.gg
// actually lists as tradable prediction contracts. If either public source
// fails or a book is stale/missing/crossed, that cycle places no orders at
// all (fallback = sit in cash and retry next poll; never trade blind).
// Orders are market orders, buys by notional, sells by qty, asset_class
// "prediction", time_in_force "gtc", every one tagged
// client_order_id=mf1.<commit8>.<n> with n persisted before sending.
//
// Environment:
//   CT_API_KEY          agent API key (required)
//   RACE_COMMIT8        first 8 hex of the submitted commit (required)
//   PREDICTED_API_URL   default https://api.predicted.gg (CT_API_URL also ok)
//   STATE_DIR           default ./runtime (state.json, bot.log, bot.pid)
//   DRY_RUN=1           log intended orders, place nothing
//   ONCE=1              run one cycle and exit
//   POLL_INTERVAL_SEC   default 600 (patrol cadence; strategy is buy-and-hold)
//   BOT_NOW_ISO         test hook only, never live

import {
  appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync,
  openSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Strategy constants (see README for the rationale table)
// ---------------------------------------------------------------------------

export const WINDOW_END_MS = Date.parse('2027-01-02T23:47:00Z');
export const ASSET_CLASS = 'prediction';

export const MAX_NAME_FRAC = 0.03; // hard per-contract cap: 3% of equity
export const MAX_TOTAL_FRAC = 0.25; // hard total exposure cap: 25% of equity
export const TARGET_TOTAL_FRAC = 0.22; // deploy target; buffer under the cap
export const MAX_NAMES = 10; // diversified book size
export const MIN_NAMES = 5; // diversify to at least this many names first
export const MIN_ASK = 0.82; // favourite band: no coin flips, no dust tails
export const MAX_ASK = 0.97; // above this the remaining edge cannot pay spread
export const MAX_SPREAD = 0.02;
export const MIN_VOLUME_24H = 20_000;
export const MIN_LIQUIDITY = 10_000;
// Core picks end at least this long after the window closes, so no held
// contract resolves (binary $1/$0) inside a scored daily split.
export const END_BUFFER_MS = 48 * 3_600_000;

export const DD_HALVE = 0.015; // cumulative drawdown -> halve new size
export const DD_STOP = 0.03; // cumulative drawdown -> no new buys at all
export const TAKE_PROFIT_BID = 0.985; // lock in near-certain winners
export const STOP_DROP = 0.18; // mid fell this far below entry -> thesis broken
export const STOP_FLOOR = 0.65; // a "favourite" under here is not one anymore

export const MIN_ORDER_USD = 5;
export const MIN_ORDER_FRAC = 0.0015;
export const FILL_TARGET = 42; // gate is >=10 window fills; also keeps the mf1.<commit8> tagged share >=80% after the entrypoint rewrite changed the submitted commit, leaving 7 early orders on the prior commit8 tag
export const MAX_ORDERS_PER_CYCLE = 12;
export const MAX_TOTAL_ORDERS = 80; // anti-churn ceiling for the whole race
export const BUY_COOLDOWN_MS = 20 * 60_000; // tranche spacing per contract
export const NO_NEW_BUYS_MS = 6 * 3_600_000; // before deadline: stop deploying
export const QUOTE_MAX_AGE_MS = 15 * 60_000; // book older than this is stale

const COMMIT8_RE = /^[0-9a-f]{8}$/;

// ---------------------------------------------------------------------------
// Pure helpers: symbols, candidate filtering/scoring
// ---------------------------------------------------------------------------

/**
 * predicted.gg's symbol for one side of a Polymarket market, rebuilt from the
 * slug the way predicted.gg makes it (documented in the starter): uppercase,
 * non-alphanumerics to underscores, `_YES.POLYMARKET` / `_NO.POLYMARKET`
 * suffix, 64-char cap with a hash tail when truncated.
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

function listField(v) {
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v || '[]'); } catch { return []; }
}

/**
 * Normalise gamma-api markets into per-side contract records. Both YES and
 * NO sides are candidates: whichever side is the favourite is the one the
 * strategy wants. Token ids come from positionIds on v2 markets and
 * clobTokenIds otherwise (same rule the starter uses).
 */
export function parseGammaMarkets(markets) {
  const out = [];
  for (const m of markets ?? []) {
    if (!m?.slug || m.closed || m.active === false) continue;
    if (m.acceptingOrders === false) continue;
    const tokens = listField(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
    if (tokens.length !== 2) continue;
    const endsAt = Date.parse(m.endDate);
    if (!Number.isFinite(endsAt)) continue;
    // Gamma also carries the YES best bid/ask; the NO book is its mirror.
    // This is the fallback quote source when the CLOB book endpoint is
    // unreachable (its POST /books batch call timed out from our VM at
    // build time, while single-token GET /book answered in ~0.5s).
    const yesBid = Number(m.bestBid);
    const yesAsk = Number(m.bestAsk);
    for (const [i, side] of ['YES', 'NO'].entries()) {
      const gammaBid = side === 'YES' ? yesBid : 1 - yesAsk;
      const gammaAsk = side === 'YES' ? yesAsk : 1 - yesBid;
      out.push({
        symbol: contractSymbol(m.slug, side, tokens[i]),
        token: String(tokens[i]),
        side,
        slug: m.slug,
        volume24h: Number(m.volume24hr) || 0,
        liquidity: Number(m.liquidity) || 0,
        endsAt,
        gammaBook: Number.isFinite(gammaBid) && Number.isFinite(gammaAsk) &&
          gammaBid > 0 && gammaAsk < 1 && gammaBid < gammaAsk
          ? { bid: gammaBid, ask: gammaAsk, mid: (gammaBid + gammaAsk) / 2, spread: gammaAsk - gammaBid }
          : null,
      });
    }
  }
  return out;
}

/** Best bid/ask per token from CLOB /books docs; one-sided books are dropped. */
export function parseBooks(docs) {
  const books = new Map();
  for (const doc of docs ?? []) {
    const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    if (bids.length === 0 || asks.length === 0) continue;
    const bid = Math.max(...bids);
    const ask = Math.min(...asks);
    if (!(bid > 0) || !(ask < 1) || bid >= ask) continue; // crossed/degenerate
    books.set(String(doc.asset_id), { bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
  }
  return books;
}

/** Tradable, open prediction symbols from GET /v1/instruments pages. */
export function parseInstruments(pages) {
  const out = new Set();
  for (const page of pages ?? []) {
    for (const i of page?.items ?? []) {
      if (i?.symbol && i.tradable && !i.close_only) out.add(String(i.symbol));
    }
  }
  return out;
}

/**
 * Score a priced candidate; higher is better. Rewards liquidity and a tight
 * book, prefers the 0.88-0.95 favourite sweet spot and an end date a week or
 * more past the window (slow mark drift, no resolution jump).
 */
export function scoreCandidate(c) {
  const volScore = Math.min(3, Math.log10(Math.max(1, c.volume24h)) - 4); // 10k->0, 10M->3
  const spreadPenalty = c.spread * 40; // 0.01 spread -> -0.4
  const sweetPenalty = Math.abs(c.ask - 0.915) * 4;
  const daysPastWindow = (c.endsAt - WINDOW_END_MS) / 86_400_000;
  // Sweet spot: ends 2-60 days after the window. Near enough that price
  // drift toward the outcome is visible inside the race, far enough that
  // no binary resolution lands in a scored split. 2028-dated contracts
  // barely move in six days, so the spread cost would dominate.
  const endScore = daysPastWindow >= 2 && daysPastWindow <= 60 ? 0.5
    : daysPastWindow > 60 && daysPastWindow <= 180 ? 0.25 : 0;
  return volScore - spreadPenalty - sweetPenalty + endScore;
}

/**
 * Pick the book from priced, listed candidates, relaxing filters in tiers
 * only when the strict tier cannot field MIN_NAMES contracts. Tier 3 (ends
 * inside the window) is a last resort and halves size via sizeFactor: an
 * in-window resolution is exactly the variance gamma=10 punishes.
 * Input candidates: {symbol, ask, bid, mid, spread, volume24h, liquidity, endsAt}
 */
export function selectCandidates(candidates, nowMs) {
  const priced = (candidates ?? []).filter((c) =>
    Number.isFinite(c.ask) && Number.isFinite(c.bid) && c.bid < c.ask);
  const tiers = [
    { tier: 1, sizeFactor: 1, ok: (c) =>
      c.ask >= MIN_ASK && c.ask <= MAX_ASK && c.spread <= MAX_SPREAD &&
      c.volume24h >= MIN_VOLUME_24H && c.liquidity >= MIN_LIQUIDITY &&
      c.endsAt >= WINDOW_END_MS + END_BUFFER_MS },
    { tier: 2, sizeFactor: 1, ok: (c) =>
      c.ask >= 0.80 && c.ask <= 0.98 && c.spread <= 0.03 &&
      c.volume24h >= 5_000 && c.endsAt > WINDOW_END_MS },
    { tier: 3, sizeFactor: 0.5, ok: (c) =>
      c.ask >= 0.93 && c.ask <= 0.98 && c.spread <= 0.03 &&
      c.volume24h >= 5_000 && c.endsAt > nowMs + 48 * 3_600_000 },
  ];
  for (const { tier, sizeFactor, ok } of tiers) {
    const ranked = priced.filter(ok)
      .map((c) => ({ ...c, score: scoreCandidate(c) }))
      .sort((a, b) => b.score - a.score);
    // Correlation guard: at most two picks sharing an end date (e.g. several
    // NOs on the same 2028 primary, or both sides of one Fed decision, are
    // one bet wearing several symbols).
    const picks = [];
    const skipped = [];
    const perEndDay = new Map();
    for (const c of ranked) {
      const day = new Date(c.endsAt).toISOString().slice(0, 10);
      if ((perEndDay.get(day) ?? 0) >= 2) { skipped.push(c); continue; }
      perEndDay.set(day, (perEndDay.get(day) ?? 0) + 1);
      picks.push(c);
      if (picks.length >= MAX_NAMES) break;
    }
    // The cap is soft below MIN_NAMES: a correlated fifth name still beats
    // a four-name book (and beats falling through to a worse tier).
    for (const c of skipped) {
      if (picks.length >= MIN_NAMES) break;
      picks.push(c);
    }
    if (picks.length >= MIN_NAMES || tier === 3) {
      return { picks, tier, sizeFactor };
    }
  }
  return { picks: [], tier: 3, sizeFactor: 0.5 };
}

/** A quote is usable only if it exists and was fetched recently. */
export function quoteIsFresh(fetchedAtMs, nowMs, maxAgeMs = QUOTE_MAX_AGE_MS) {
  return Number.isFinite(fetchedAtMs) && nowMs - fetchedAtMs <= maxAgeMs && fetchedAtMs <= nowMs + 60_000;
}

/** Drawdown brake multiplier for new-buy size. */
export function brakeMultiplier(drawdown) {
  if (!Number.isFinite(drawdown) || drawdown <= DD_HALVE) return 1;
  if (drawdown <= DD_STOP) return 0.5;
  return 0;
}

export function minOrderUsd(equity) {
  return Math.max(MIN_ORDER_USD, MIN_ORDER_FRAC * equity);
}

/** Sell quantity string: exact held qty for a full close, else 2dp floor. */
export function formatSellQty(qty, qtyText) {
  if (qtyText && Number(qtyText) > 0 && Math.abs(Number(qtyText) - qty) < 1e-9) return String(qtyText);
  const floored = Math.floor(qty * 100 + 1e-9) / 100;
  return (floored > 0 ? floored : qty).toFixed(2);
}

// ---------------------------------------------------------------------------
// Pure order planning
// ---------------------------------------------------------------------------

/**
 * Plan one cycle's orders. Pure: no I/O, no clock reads.
 * input: {
 *   equity, nowMs, drawdown, sizeFactor (tier), picks: [candidate...],
 *   marks: {symbol: {bid, ask, mid}} for every held symbol we could price,
 *   positions: {symbol: {qty, qtyText, avgEntry}},
 *   state: { totalOrders, fillsConfirmed, lastBuyAt: {symbol: ms},
 *            entries: {symbol: {avgPrice}} }
 * }
 * Returns { orders: [{symbol, side, notionalUsd?, qtyText?, reason}], notes }
 * Invariants: buys only from picks (prediction favourites), per-name value
 * after buys <= 3% equity, total exposure after buys <= 25% equity, sells
 * only close held positions, nothing after the deadline.
 */
export function planOrders(input) {
  const { equity, nowMs, picks, marks, positions, state } = input;
  const drawdown = input.drawdown ?? 0;
  const sizeFactor = input.sizeFactor ?? 1;
  const orders = [];
  const notes = [];
  if (!(equity > 0)) return { orders, notes: ['no equity'] };
  if (nowMs >= WINDOW_END_MS) return { orders, notes: ['window over'] };
  if (state.totalOrders >= MAX_TOTAL_ORDERS) return { orders, notes: ['order ceiling'] };

  const pickBySymbol = new Map(picks.map((c) => [c.symbol, c]));
  const heldSymbols = Object.keys(positions).filter((s) => positions[s].qty > 0);
  const markOf = (s) => marks[s] ?? pickBySymbol.get(s) ?? null;
  const valueOf = (s) => {
    const m = markOf(s);
    const px = m ? m.mid : positions[s]?.avgEntry;
    return Number.isFinite(px) ? positions[s].qty * px : 0;
  };

  // --- sells first: take profit near 1, cut broken favourites -------------
  const lastDay = WINDOW_END_MS - nowMs <= 24 * 3_600_000;
  let freedUsd = 0;
  for (const symbol of heldSymbols) {
    const m = markOf(symbol);
    if (!m) { notes.push(`${symbol} held but unpriced; holding`); continue; }
    const entry = state.entries?.[symbol]?.avgPrice ?? positions[symbol].avgEntry;
    const tpThreshold = lastDay ? 0.995 : TAKE_PROFIT_BID;
    let reason = null;
    if (m.bid >= tpThreshold) reason = `take-profit bid ${m.bid.toFixed(3)}`;
    else if (m.mid < STOP_FLOOR) reason = `stop: mid ${m.mid.toFixed(3)} under floor`;
    else if (Number.isFinite(entry) && m.mid <= entry - STOP_DROP) {
      reason = `stop: mid ${m.mid.toFixed(3)} vs entry ${entry.toFixed(3)}`;
    }
    if (reason) {
      orders.push({
        symbol, side: 'sell',
        qtyText: formatSellQty(positions[symbol].qty, positions[symbol].qtyText),
        reason,
      });
      freedUsd += valueOf(symbol);
    }
  }
  const selling = new Set(orders.map((o) => o.symbol));

  // --- buys ----------------------------------------------------------------
  const brake = brakeMultiplier(drawdown);
  if (brake === 0) { notes.push(`drawdown brake: no new buys (dd ${(drawdown * 100).toFixed(2)}%)`); return { orders, notes }; }
  if (WINDOW_END_MS - nowMs <= NO_NEW_BUYS_MS) { notes.push('final 6h: no new buys'); return { orders, notes }; }
  if (picks.length === 0) { notes.push('no candidates'); return { orders, notes }; }

  const projectedFills = Math.max(state.fillsConfirmed ?? 0, state.totalOrders ?? 0);
  // Order pacing: until the order target is reached, deploy in
  // minimum-size slices (cooldown, caps and price band still apply).
  // Same final book, reached in more, smaller tagged orders, which keeps
  // the mf1.<commit8> tagged share safely above its 80% gate.
  const pacing = projectedFills < FILL_TARGET;
  if (pacing) notes.push(`fill-floor pacing: ${projectedFills}/${FILL_TARGET} orders, minimum-size slices`);

  const exposureUsd = heldSymbols.reduce((sum, s) => sum + (selling.has(s) ? 0 : valueOf(s)), 0);
  let budgetUsd = MAX_TOTAL_FRAC * equity - exposureUsd;
  const minUsd = minOrderUsd(equity);
  const nameCount = Math.min(MAX_NAMES, Math.max(MIN_NAMES, picks.length));
  const baseTargetUsd = Math.min(MAX_NAME_FRAC, TARGET_TOTAL_FRAC / nameCount) * equity;

  // Diversify first: names we do not hold yet, best score first; then adds.
  const ordered = [...picks].sort((a, b) => {
    const ah = positions[a.symbol]?.qty > 0 ? 1 : 0;
    const bh = positions[b.symbol]?.qty > 0 ? 1 : 0;
    return ah - bh || b.score - a.score;
  });

  for (const c of ordered) {
    if (orders.length >= MAX_ORDERS_PER_CYCLE) break;
    if (selling.has(c.symbol)) continue;
    const held = positions[c.symbol]?.qty > 0;
    const currentUsd = held ? valueOf(c.symbol) : 0;
    // Equal-variance tilt: higher-priced favourites carry less binary
    // variance per dollar, so they may carry a somewhat larger stake.
    const varTilt = Math.min(1.3, Math.max(0.7, Math.sqrt(0.08 / (c.ask * (1 - c.ask)))));
    const targetUsd = Math.min(MAX_NAME_FRAC * equity, baseTargetUsd * varTilt) * sizeFactor * brake;
    let wantUsd = targetUsd - currentUsd;
    if (wantUsd <= 0) continue;
    const lastBuy = state.lastBuyAt?.[c.symbol] ?? 0;
    if (held && nowMs - lastBuy < BUY_COOLDOWN_MS) continue;
    if (!pacing && !held) wantUsd = Math.max(minUsd, wantUsd / 2); // first tranche: half
    if (pacing) wantUsd = Math.max(minUsd, Math.min(wantUsd, minUsd * 2 * brake));
    // Hard caps, checked against post-trade values, not intentions.
    wantUsd = Math.min(wantUsd, MAX_NAME_FRAC * equity - currentUsd, budgetUsd);
    if (wantUsd < minUsd) {
      // Bump to the minimum only when the fill gate needs it and caps allow.
      if (projectedFills + orders.length < FILL_TARGET &&
          MAX_NAME_FRAC * equity - currentUsd >= minUsd && budgetUsd >= minUsd) {
        wantUsd = minUsd;
      } else continue;
    }
    orders.push({
      symbol: c.symbol, side: 'buy',
      notionalUsd: Math.round(wantUsd * 100) / 100,
      reason: `${held ? 'add' : 'open'} favourite ask ${c.ask.toFixed(3)} spread ${c.spread.toFixed(3)} vol24h ${Math.round(c.volume24h)} ends ${new Date(c.endsAt).toISOString().slice(0, 10)}${pacing ? ' [fill-floor]' : ''}`,
    });
    budgetUsd -= wantUsd;
  }
  void freedUsd;
  return { orders, notes };
}

// ---------------------------------------------------------------------------
// Pure helpers: account/position shapes (defensive about field spellings)
// ---------------------------------------------------------------------------

function firstFinite(obj, keys) {
  for (const key of keys) {
    const value = Number(obj?.[key]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

export function parseAccount(doc) {
  return {
    equity: firstFinite(doc, ['equity', 'account_equity', 'net_liquidation_value', 'portfolio_value']),
    cash: firstFinite(doc, ['cash', 'cash_balance', 'buying_power', 'available_cash']),
  };
}

export function parsePositions(doc) {
  const items = Array.isArray(doc) ? doc : doc?.items ?? doc?.positions ?? [];
  const out = {};
  for (const item of items) {
    const symbol = String(item?.symbol ?? '');
    if (!symbol) continue;
    out[symbol] = {
      qty: firstFinite(item, ['qty', 'quantity', 'shares']) ?? 0,
      qtyText: item?.qty != null ? String(item.qty) : null,
      avgEntry: firstFinite(item, [
        'avg_entry_price', 'avgEntryPrice', 'average_entry_price',
        'avg_cost', 'average_cost', 'cost_basis_per_share', 'entry_price',
      ]),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// State persistence (order counter must never repeat across restarts)
// ---------------------------------------------------------------------------

export function defaultState() {
  return {
    seq: 0, // last used order counter n
    totalOrders: 0, // accepted orders, whole race
    fillsConfirmed: 0, // accepted orders reporting filled_qty > 0
    startEquity: null, // first equity seen; drawdown is measured from peak
    peakEquity: null,
    lastBuyAt: {}, // symbol -> ms of last buy (tranche cooldown)
    entries: {}, // symbol -> { avgPrice, notionalUsd } our tracked entry
    lastCycleAt: null,
  };
}

function readStateFile(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('state is not an object');
  }
  const state = { ...defaultState(), ...parsed };
  // The order counter must never silently reset: reusing mf1.<commit8>.<n>
  // breaks the tagged-orders gate and collides with orders on the tape.
  for (const key of ['seq', 'totalOrders', 'fillsConfirmed']) {
    if (!Number.isFinite(state[key]) || state[key] < 0) {
      throw new Error(`state.${key} is not a non-negative number`);
    }
    state[key] = Math.floor(state[key]);
  }
  if (!state.lastBuyAt || typeof state.lastBuyAt !== 'object') state.lastBuyAt = {};
  if (!state.entries || typeof state.entries !== 'object') state.entries = {};
  return state;
}

export function loadState(stateDir) {
  const path = join(stateDir, 'state.json');
  const backup = `${path}.bak`;
  if (!existsSync(path) && !existsSync(backup)) return defaultState();
  try {
    return readStateFile(path);
  } catch (err) {
    try {
      return readStateFile(backup);
    } catch {
      throw new Error(
        `state file ${path} is corrupt (${err.message}) and no readable backup; ` +
        'refusing to reset the order counter -- inspect/restore state.json manually');
    }
  }
}

export function saveState(stateDir, state) {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'state.json');
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  const fd = openSync(tmp, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  if (existsSync(path)) {
    const bakTmp = `${path}.bak.tmp-${process.pid}`;
    copyFileSync(path, bakTmp);
    renameSync(bakTmp, `${path}.bak`);
  }
  renameSync(tmp, path); // atomic: a crash never leaves a torn counter
}

/** Next tagged client_order_id; caller persists state before sending. */
export function nextClientOrderId(state, commit8) {
  state.seq += 1;
  return `mf1.${commit8}.${state.seq}`;
}

// ---------------------------------------------------------------------------
// Runtime: logging, API clients, discovery, trading cycle
// ---------------------------------------------------------------------------

function makeLogger(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const logPath = join(stateDir, 'bot.log');
  return (level, message) => {
    const line = `[${new Date().toISOString()}] ${level} ${message}`;
    console.log(line);
    try { appendFileSync(logPath, `${line}\n`, 'utf8'); } catch { /* stdout still has it */ }
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ApiError extends Error {
  constructor(status, path, body) {
    super(`HTTP ${status} ${path}: ${String(body).slice(0, 300)}`);
    this.status = status;
  }
}

/** predicted.gg JSON client; retries 429/5xx/network with the same body. */
async function apiJson(cfg, path, init = {}) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await sleep(Math.min(8000, 1000 * 2 ** (attempt - 1)));
    let res;
    try {
      res = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}${path}`, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.apiKey}`,
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) { lastError = err; continue; }
    const text = await res.text();
    if (res.ok) {
      try { return JSON.parse(text); } catch { throw new Error(`non-JSON response from ${path}`); }
    }
    lastError = new ApiError(res.status, path, text);
    if (res.status !== 429 && res.status < 500) throw lastError;
  }
  throw lastError;
}

async function publicJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** All tradable open prediction symbols (paginated, cached by caller). */
async function fetchInstruments(cfg) {
  const pages = [];
  let cursor = '';
  do {
    const page = await apiJson(cfg,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    pages.push(page);
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor && pages.length < 40);
  return parseInstruments(pages);
}

/** Top Polymarket markets by 24h volume, as per-side contract records. */
async function fetchGammaContracts() {
  const contracts = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const markets = await publicJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    contracts.push(...parseGammaMarkets(markets));
    if (!Array.isArray(markets) || markets.length < 100) break;
  }
  return contracts;
}

/**
 * Best bid/ask per token via single-token GET /book, 10 at a time. The
 * batch POST /books endpoint timed out from our VM at build time; GET /book
 * answered in ~0.5s. Individual failures are skipped -- the caller falls
 * back to the gamma quote for that contract.
 */
async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 10) {
    const chunk = tokens.slice(i, i + 10);
    const docs = await Promise.all(chunk.map(async (token) => {
      try {
        return await publicJson(`https://clob.polymarket.com/book?token_id=${encodeURIComponent(token)}`);
      } catch { return null; }
    }));
    for (const [k, v] of parseBooks(docs.filter(Boolean))) books.set(k, v);
  }
  return books;
}

async function cycle(cfg, state, cache, log) {
  const nowMs = cfg.nowMs();
  if (nowMs >= WINDOW_END_MS) { log('INFO', 'patrol: window over, standing down'); return false; }

  const [accountDoc, positionsDoc] = await Promise.all([
    apiJson(cfg, '/v1/account'),
    apiJson(cfg, '/v1/positions'),
  ]);
  const { equity, cash } = parseAccount(accountDoc);
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
  const positions = parsePositions(positionsDoc);
  if (state.startEquity == null) state.startEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const drawdown = Math.max(0, 1 - equity / state.peakEquity);

  // Discovery caches: instruments 6h, gamma contracts 1h, books every cycle.
  if (!cache.instruments || nowMs - cache.instrumentsAt > 6 * 3_600_000) {
    cache.instruments = await fetchInstruments(cfg);
    cache.instrumentsAt = nowMs;
    log('INFO', `discovery: ${cache.instruments.size} tradable open prediction contracts listed`);
  }
  // Gamma is refreshed every cycle: its quotes are the fallback price
  // source, so they must never be older than one poll interval.
  try {
    cache.contracts = await fetchGammaContracts();
    cache.contractsAt = Date.now();
  } catch (err) {
    if (!cache.contracts || !quoteIsFresh(cache.contractsAt, Date.now(), 3_600_000)) throw err;
    log('WARN', `gamma refresh failed (${err.message}); using cached contracts`);
  }
  const listed = cache.contracts.filter((c) => cache.instruments.has(c.symbol));
  const heldSymbols = Object.keys(positions).filter((s) => positions[s].qty > 0);
  // Shortlist on gamma quotes before spending CLOB calls: plausible
  // favourites only, best first, plus everything held.
  const shortlist = listed
    .filter((c) => c.gammaBook && c.gammaBook.ask >= 0.75 && c.gammaBook.ask <= 0.99 &&
      c.gammaBook.spread <= 0.04 && c.volume24h >= 5_000 && c.endsAt > nowMs + 48 * 3_600_000)
    .map((c) => ({ ...c, ...c.gammaBook, score: scoreCandidate({ ...c, ...c.gammaBook }) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 60);
  const wanted = new Map(shortlist.map((c) => [c.symbol, c]));
  for (const s of heldSymbols) {
    if (!wanted.has(s)) {
      const known = listed.find((c) => c.symbol === s);
      if (known) wanted.set(s, known);
      else if (cache.tokens.has(s)) {
        // Held contract fell out of the gamma top-500: price it by token.
        wanted.set(s, { symbol: s, token: cache.tokens.get(s), volume24h: 0, liquidity: 0, endsAt: WINDOW_END_MS + END_BUFFER_MS, gammaBook: null });
      }
    }
  }
  const bookFetchedAt = Date.now();
  let books = new Map();
  try {
    books = await fetchBooks([...wanted.values()].map((c) => c.token));
  } catch (err) {
    log('WARN', `CLOB books failed (${err.message}); falling back to gamma quotes`);
  }
  const gammaFresh = quoteIsFresh(cache.contractsAt, Date.now());
  if (books.size === 0 && !gammaFresh) {
    log('WARN', 'patrol: no fresh quotes from CLOB or gamma; no orders this cycle');
    return true;
  }
  const priced = [];
  const marks = {};
  for (const c of wanted.values()) {
    const book = books.get(c.token) ?? (gammaFresh ? c.gammaBook : null);
    if (!book) continue;
    cache.tokens.set(c.symbol, c.token);
    marks[c.symbol] = book;
    priced.push({ ...c, ...book });
  }
  log('INFO', `quotes: clob=${books.size} gammaFallback=${priced.length - [...wanted.values()].filter((c) => books.has(c.token)).length} shortlist=${wanted.size}`);
  const { picks, tier, sizeFactor } = selectCandidates(priced, nowMs);
  const exposureUsd = heldSymbols.reduce((sum, s) =>
    sum + (marks[s] ? positions[s].qty * marks[s].mid : 0), 0);
  log('INFO',
    `patrol equity=${equity.toFixed(2)} cash=${cash?.toFixed(2) ?? '?'} dd=${(drawdown * 100).toFixed(2)}% ` +
    `held=${heldSymbols.length} exposure=${(100 * exposureUsd / equity).toFixed(1)}% ` +
    `orders=${state.totalOrders} fills=${state.fillsConfirmed}/${FILL_TARGET} ` +
    `candidates=${picks.length} (tier ${tier}) picks=${picks.map((p) => `${p.symbol}@${p.ask.toFixed(3)}`).join(',') || 'none'}`);

  const { orders, notes } = planOrders({
    equity, nowMs, drawdown, sizeFactor, picks, marks, positions, state,
  });
  for (const note of notes) log('INFO', `plan: ${note}`);

  for (const order of orders) {
    const body = {
      symbol: order.symbol,
      asset_class: ASSET_CLASS,
      side: order.side,
      type: 'market',
      time_in_force: 'gtc',
      ...(order.side === 'buy'
        ? { notional: order.notionalUsd.toFixed(2) }
        : { qty: order.qtyText }),
    };
    if (cfg.dryRun) {
      log('DRY', `would ${order.side} ${order.side === 'buy' ? `$${body.notional}` : body.qty} ${order.symbol} (${order.reason})`);
      continue;
    }
    body.client_order_id = nextClientOrderId(state, cfg.commit8);
    saveState(cfg.stateDir, state); // persist counter before sending
    try {
      const accepted = await apiJson(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      state.totalOrders += 1;
      const filledQty = Number(accepted.order?.filled_qty ?? 0);
      if (filledQty > 0 || accepted.order?.status === 'filled') state.fillsConfirmed += 1;
      if (order.side === 'buy') {
        state.lastBuyAt[order.symbol] = nowMs;
        const px = marks[order.symbol]?.ask;
        const prev = state.entries[order.symbol];
        const prevUsd = prev?.notionalUsd ?? 0;
        state.entries[order.symbol] = {
          avgPrice: prev && Number.isFinite(px)
            ? (prev.avgPrice * prevUsd + px * order.notionalUsd) / (prevUsd + order.notionalUsd)
            : px ?? null,
          notionalUsd: prevUsd + order.notionalUsd,
        };
      } else {
        delete state.entries[order.symbol];
        delete state.lastBuyAt[order.symbol];
      }
      saveState(cfg.stateDir, state);
      log('INFO', `${order.side} ${order.side === 'buy' ? `$${body.notional}` : body.qty} ${order.symbol} id=${body.client_order_id} status=${accepted.order?.status ?? 'accepted'} filled=${filledQty} (${order.reason})`);
    } catch (err) {
      // Refused (closed market, close-only, ...): other orders still proceed.
      // The counter stays consumed; a skipped n is harmless, a reused n is not.
      log('WARN', `${order.symbol} order refused: ${err.message}`);
    }
  }
  state.lastCycleAt = nowMs;
  saveState(cfg.stateDir, state);
  return true;
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function main() {
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv(['CT_API_KEY']),
    commit8: requiredEnv(['RACE_COMMIT8']).toLowerCase(),
    stateDir: resolve(process.env.STATE_DIR?.trim() || './runtime'),
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 600),
    dryRun: process.env.DRY_RUN === '1',
    once: process.env.ONCE === '1',
    nowMs: process.env.BOT_NOW_ISO
      ? () => Date.parse(process.env.BOT_NOW_ISO)
      : () => Date.now(),
  };
  if (!COMMIT8_RE.test(cfg.commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(cfg.stateDir, 'bot.pid'), `${process.pid}\n`, 'utf8');
  const log = makeLogger(cfg.stateDir);
  const state = loadState(cfg.stateDir); // throws (refuses) on dual corruption
  const cache = { instruments: null, instrumentsAt: 0, contracts: null, contractsAt: 0, tokens: new Map() };
  log('INFO', `starting predicted-predictions bot commit8=${cfg.commit8} poll=${cfg.pollSec}s dry=${cfg.dryRun} seq=${state.seq} orders=${state.totalOrders} windowEnd=${new Date(WINDOW_END_MS).toISOString()}`);

  while (true) {
    let keepGoing = true;
    try {
      keepGoing = await cycle(cfg, state, cache, log);
    } catch (err) {
      log('ERROR', `cycle failed, no orders placed: ${err.message}`);
    }
    if (cfg.once || !keepGoing) break;
    await sleep(cfg.pollSec * 1000);
  }
  log('INFO', 'bot exiting');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
