// Offline tests for the predicted-predictions bot + bind helper.
// Run: node --test node/test.mjs   (no network, no credentials)

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  brakeMultiplier, contractSymbol, defaultState, FILL_TARGET, loadState,
  MAX_NAME_FRAC, MAX_TOTAL_FRAC, minOrderUsd, nextClientOrderId,
  parseAccount, parseBooks, parseGammaMarkets, parseInstruments,
  parsePositions, planOrders, quoteIsFresh, saveState, selectCandidates,
  WINDOW_END_MS,
} from './bot.mjs';
import { buildBindOrder, computeBindNonce, DEFAULT_SLUG, toLowerBase32 } from './bind.mjs';

const NOW = Date.parse('2026-12-28T12:00:00Z'); // mid-window
const FAR_END = WINDOW_END_MS + 14 * 86_400_000;

const cand = (i, over = {}) => ({
  symbol: `MKT_${i}_YES.POLYMARKET`,
  ask: 0.92, bid: 0.91, mid: 0.915, spread: 0.01,
  volume24h: 500_000, liquidity: 100_000, endsAt: FAR_END + i * 86_400_000, score: 2 - i * 0.01,
  ...over,
});
const picks = (n) => Array.from({ length: n }, (_, i) => cand(i));
const freshState = (over = {}) => ({
  totalOrders: 0, fillsConfirmed: 0, lastBuyAt: {}, entries: {}, ...over,
});
const plan = (over = {}) => planOrders({
  equity: 10_000, nowMs: NOW, drawdown: 0, sizeFactor: 1,
  picks: picks(10), marks: {}, positions: {}, state: freshState(), ...over,
});

// --- tagging ---------------------------------------------------------------

test('client_order_id tagging: mf1.<commit8>.<n>, monotonic', () => {
  const state = defaultState();
  assert.equal(nextClientOrderId(state, 'abcd1234'), 'mf1.abcd1234.1');
  assert.equal(nextClientOrderId(state, 'abcd1234'), 'mf1.abcd1234.2');
  assert.match(nextClientOrderId(state, '0123cdef'), /^mf1\.[0-9a-f]{8}\.\d+$/);
});

// --- candidate selection -----------------------------------------------------

test('contractSymbol rebuilds predicted.gg symbols from slugs', () => {
  assert.equal(contractSymbol('us-strike-on-cuba-by-december-31', 'NO', '123'),
    'US_STRIKE_ON_CUBA_BY_DECEMBER_31_NO.POLYMARKET');
  const long = contractSymbol('a'.repeat(100), 'YES', 'tok');
  assert.ok(long.length <= 64 && long.endsWith('_YES.POLYMARKET'), long);
});

test('parseGammaMarkets: both sides, v2 positionIds, closed skipped', () => {
  const out = parseGammaMarkets([
    { slug: 'will-x-happen', version: 'v2', positionIds: ['11', '22'], clobTokenIds: '["99","98"]',
      endDate: '2027-02-01T00:00:00Z', volume24hr: 1234, liquidity: '5678', active: true, closed: false },
    { slug: 'done-market', version: 'v1', clobTokenIds: '["1","2"]',
      endDate: '2027-02-01T00:00:00Z', closed: true },
    { slug: 'no-orders', version: 'v1', clobTokenIds: '["1","2"]',
      endDate: '2027-02-01T00:00:00Z', acceptingOrders: false },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((c) => c.symbol),
    ['WILL_X_HAPPEN_YES.POLYMARKET', 'WILL_X_HAPPEN_NO.POLYMARKET']);
  assert.equal(out[0].token, '11');
  assert.equal(out[1].liquidity, 5678);
});

test('parseGammaMarkets: NO gamma book mirrors YES best bid/ask', () => {
  const out = parseGammaMarkets([
    { slug: 'will-x', version: 'v1', clobTokenIds: '["1","2"]', bestBid: 0.10, bestAsk: 0.11,
      endDate: '2027-02-01T00:00:00Z', volume24hr: 1, liquidity: 1 },
  ]);
  assert.equal(out[0].gammaBook.ask, 0.11);
  assert.ok(Math.abs(out[1].gammaBook.bid - 0.89) < 1e-9);
  assert.ok(Math.abs(out[1].gammaBook.ask - 0.90) < 1e-9);
});

test('selectCandidates caps correlated same-end-date picks at two', () => {
  const sameDay = picks(8).map((c) => ({ ...c, endsAt: FAR_END }));
  const mixed = [...sameDay, ...picks(8).map((c, i) => ({
    ...c, symbol: `ALT_${i}_YES.POLYMARKET`, endsAt: FAR_END + (i + 1) * 86_400_000, score: 0,
  }))];
  const { picks: chosen } = selectCandidates(mixed, NOW);
  assert.equal(chosen.filter((c) => c.endsAt === FAR_END).length, 2);
  assert.ok(chosen.length >= 5);
});

test('parseBooks: best bid/ask, one-sided and crossed books dropped', () => {
  const books = parseBooks([
    { asset_id: 'a', bids: [{ price: '0.90' }, { price: '0.91' }], asks: [{ price: '0.93' }, { price: '0.92' }] },
    { asset_id: 'b', bids: [{ price: '0.5' }], asks: [] },
    { asset_id: 'c', bids: [{ price: '0.95' }], asks: [{ price: '0.94' }] },
  ]);
  assert.equal(books.size, 1);
  assert.equal(books.get('a').bid, 0.91);
  assert.equal(books.get('a').ask, 0.92);
});

test('parseInstruments: only tradable, not close-only', () => {
  const set = parseInstruments([{ items: [
    { symbol: 'A_YES.POLYMARKET', tradable: true, close_only: false },
    { symbol: 'B_YES.POLYMARKET', tradable: true, close_only: true },
    { symbol: 'C_YES.POLYMARKET', tradable: false, close_only: false },
  ] }]);
  assert.deepEqual([...set], ['A_YES.POLYMARKET']);
});

test('selectCandidates tier 1: favourites ending after window only', () => {
  const all = [
    ...picks(6),
    cand(90, { ask: 0.55, bid: 0.54, mid: 0.545 }), // coin flip: excluded
    cand(91, { endsAt: NOW + 86_400_000 }), // resolves in window: excluded
    cand(92, { spread: 0.05, bid: 0.87 }), // wide book: excluded
    cand(93, { volume24h: 100 }), // illiquid: excluded
  ];
  const { picks: chosen, tier } = selectCandidates(all, NOW);
  assert.equal(tier, 1);
  assert.equal(chosen.length, 6);
});

test('selectCandidates relaxes tiers, tier 3 halves size', () => {
  const inWindow = picks(6).map((c, i) => ({ ...c, ask: 0.95, bid: 0.94, mid: 0.945, endsAt: NOW + (3 + i) * 86_400_000 }));
  const { picks: chosen, tier, sizeFactor } = selectCandidates(inWindow, NOW);
  assert.equal(tier, 3);
  assert.equal(sizeFactor, 0.5);
  assert.equal(chosen.length, 6);
  assert.equal(selectCandidates([], NOW).picks.length, 0);
});

// --- sizing caps ---------------------------------------------------------------

test('first cycle: diversified first tranches, caps respected', () => {
  const { orders } = plan();
  const buys = orders.filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 5, `only ${buys.length} buys`);
  assert.equal(new Set(buys.map((o) => o.symbol)).size, buys.length);
  for (const o of buys) {
    assert.ok(o.notionalUsd <= MAX_NAME_FRAC * 10_000 + 0.01, `${o.symbol} ${o.notionalUsd}`);
    assert.ok(o.notionalUsd >= minOrderUsd(10_000) - 0.01);
  }
  const total = buys.reduce((s, o) => s + o.notionalUsd, 0);
  assert.ok(total <= MAX_TOTAL_FRAC * 10_000 + 0.01, `total ${total}`);
});

test('total exposure cap binds when already heavily invested', () => {
  const positions = {};
  const marks = {};
  for (let i = 0; i < 10; i++) {
    positions[`MKT_${i}_YES.POLYMARKET`] = { qty: 26, qtyText: '26', avgEntry: 0.92 };
    marks[`MKT_${i}_YES.POLYMARKET`] = { bid: 0.91, ask: 0.92, mid: 0.915, spread: 0.01 };
  }
  // 10 * 26 * 0.915 = $237.90 on $1000 equity = 23.8% already.
  const { orders } = plan({ equity: 1000, positions, marks });
  const buys = orders.filter((o) => o.side === 'buy');
  const total = buys.reduce((s, o) => s + o.notionalUsd, 0);
  assert.ok(237.9 + total <= MAX_TOTAL_FRAC * 1000 + 0.01, `total buy ${total}`);
});

test('per-name cap: a name at 3% gets no add', () => {
  const positions = { 'MKT_0_YES.POLYMARKET': { qty: 330, qtyText: '330', avgEntry: 0.92 } };
  const marks = { 'MKT_0_YES.POLYMARKET': { bid: 0.91, ask: 0.92, mid: 0.915, spread: 0.01 } };
  const { orders } = plan({ positions, marks });
  assert.ok(!orders.some((o) => o.symbol === 'MKT_0_YES.POLYMARKET' && o.side === 'buy'));
});

test('second tranche waits out the cooldown, then tops up', () => {
  const positions = { 'MKT_0_YES.POLYMARKET': { qty: 120, qtyText: '120', avgEntry: 0.92 } };
  const marks = { 'MKT_0_YES.POLYMARKET': { bid: 0.91, ask: 0.92, mid: 0.915, spread: 0.01 } };
  const recent = plan({ positions, marks, state: freshState({ lastBuyAt: { 'MKT_0_YES.POLYMARKET': NOW - 60_000 } }) });
  assert.ok(!recent.orders.some((o) => o.symbol === 'MKT_0_YES.POLYMARKET'));
  const later = plan({ positions, marks, state: freshState({ lastBuyAt: { 'MKT_0_YES.POLYMARKET': NOW - 3_600_000 } }) });
  assert.ok(later.orders.some((o) => o.symbol === 'MKT_0_YES.POLYMARKET' && o.side === 'buy'));
});

// --- brakes, exits, deadline ---------------------------------------------------

test('drawdown brake: halve past 1.5%, stop new buys past 3%', () => {
  assert.equal(brakeMultiplier(0.01), 1);
  assert.equal(brakeMultiplier(0.02), 0.5);
  assert.equal(brakeMultiplier(0.031), 0);
  const stopped = plan({ drawdown: 0.04 });
  assert.equal(stopped.orders.filter((o) => o.side === 'buy').length, 0);
  const halved = plan({ drawdown: 0.02 });
  const normal = plan();
  const sum = (r) => r.orders.reduce((s, o) => s + (o.notionalUsd ?? 0), 0);
  assert.ok(sum(halved) < sum(normal), `${sum(halved)} !< ${sum(normal)}`);
});

test('take-profit and stop sells close held positions', () => {
  const positions = {
    'MKT_0_YES.POLYMARKET': { qty: 100, qtyText: '100', avgEntry: 0.92 },
    'MKT_1_YES.POLYMARKET': { qty: 50, qtyText: '50', avgEntry: 0.92 },
    'MKT_2_YES.POLYMARKET': { qty: 50, qtyText: '50', avgEntry: 0.92 },
  };
  const marks = {
    'MKT_0_YES.POLYMARKET': { bid: 0.99, ask: 0.995, mid: 0.9925, spread: 0.005 },
    'MKT_1_YES.POLYMARKET': { bid: 0.70, ask: 0.71, mid: 0.705, spread: 0.01 },
    'MKT_2_YES.POLYMARKET': { bid: 0.91, ask: 0.92, mid: 0.915, spread: 0.01 },
  };
  const { orders } = plan({ positions, marks, picks: [] });
  const sells = orders.filter((o) => o.side === 'sell');
  assert.deepEqual(sells.map((o) => o.symbol).sort(),
    ['MKT_0_YES.POLYMARKET', 'MKT_1_YES.POLYMARKET']);
  assert.equal(sells.find((o) => o.symbol.startsWith('MKT_0')).qtyText, '100');
});

test('no orders after deadline; no new buys in final 6h', () => {
  assert.equal(plan({ nowMs: WINDOW_END_MS + 1000 }).orders.length, 0);
  const late = plan({ nowMs: WINDOW_END_MS - 3_600_000 });
  assert.equal(late.orders.filter((o) => o.side === 'buy').length, 0);
});

// --- fill floor ------------------------------------------------------------------

test('fill-floor mode deploys minimum size late in the window', () => {
  const lateNow = WINDOW_END_MS - 24 * 3_600_000;
  const { orders, notes } = plan({
    nowMs: lateNow,
    state: freshState({ totalOrders: 3, fillsConfirmed: 3 }),
  });
  assert.ok(notes.some((n) => n.includes('fill-floor')));
  const buys = orders.filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 5);
  for (const o of buys) assert.ok(o.notionalUsd <= minOrderUsd(10_000) * 2 + 0.01);
});

test('deployment reaches the fill target in repeated pacing slices', () => {
  // Simulate pacing cycles an hour apart (past cooldown): each cycle adds
  // minimum-size slices until the order target is reached, caps intact.
  const positions = {}; const marks = {}; const lastBuyAt = {};
  let totalOrders = 0;
  for (let cycle = 0; cycle < 8 && totalOrders < FILL_TARGET; cycle++) {
    const buys = plan({
      nowMs: NOW + cycle * 3_600_000, positions, marks,
      state: freshState({ totalOrders, fillsConfirmed: totalOrders, lastBuyAt }),
    }).orders.filter((o) => o.side === 'buy');
    assert.ok(buys.length > 0, `cycle ${cycle} placed no buys`);
    for (const o of buys) {
      assert.ok(o.notionalUsd <= minOrderUsd(10_000) * 2 + 0.01, `${o.symbol} ${o.notionalUsd}`);
      const prev = positions[o.symbol]?.qty ?? 0;
      positions[o.symbol] = { qty: prev + o.notionalUsd / 0.92, qtyText: String(prev + o.notionalUsd / 0.92), avgEntry: 0.92 };
      marks[o.symbol] = { bid: 0.91, ask: 0.92, mid: 0.915, spread: 0.01 };
      lastBuyAt[o.symbol] = NOW + cycle * 3_600_000;
    }
    totalOrders += buys.length;
  }
  assert.ok(totalOrders >= FILL_TARGET, `${totalOrders} < ${FILL_TARGET}`);
});

// --- stale / missing quotes --------------------------------------------------------

test('quoteIsFresh rejects stale and future quotes', () => {
  assert.equal(quoteIsFresh(NOW - 60_000, NOW), true);
  assert.equal(quoteIsFresh(NOW - 3_600_000, NOW), false);
  assert.equal(quoteIsFresh(null, NOW), false);
  assert.equal(quoteIsFresh(NOW + 3_600_000, NOW), false);
});

test('no candidates or no equity means zero orders', () => {
  assert.equal(plan({ picks: [] }).orders.length, 0);
  assert.equal(plan({ equity: 0 }).orders.length, 0);
  // Held but unpriced: hold, never blind-sell.
  const { orders } = plan({
    picks: [],
    positions: { 'MKT_0_YES.POLYMARKET': { qty: 10, qtyText: '10', avgEntry: 0.9 } },
    marks: {},
  });
  assert.equal(orders.length, 0);
});

// --- account/position parsing --------------------------------------------------------

test('parseAccount and parsePositions defensive shapes', () => {
  assert.equal(parseAccount({ equity: '12345.6', cash: 100 }).equity, 12345.6);
  assert.equal(parseAccount({}).equity, null);
  const pos = parsePositions({ items: [{ symbol: 'A_YES.POLYMARKET', qty: '12.5', avg_entry_price: '0.9' }] });
  assert.equal(pos['A_YES.POLYMARKET'].qty, 12.5);
  assert.equal(pos['A_YES.POLYMARKET'].avgEntry, 0.9);
});

// --- state persistence -----------------------------------------------------------------

test('state round-trips atomically with backup; dual corruption refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pred-state-'));
  try {
    assert.equal(loadState(dir).seq, 0); // fresh dir
    const s1 = { ...defaultState(), seq: 7, totalOrders: 7 };
    saveState(dir, s1);
    assert.equal(loadState(dir).seq, 7);
    saveState(dir, { ...s1, seq: 8, totalOrders: 8 });
    assert.equal(loadState(dir).seq, 8);
    // Corrupt main, backup (seq 7) still readable.
    writeFileSync(join(dir, 'state.json'), '{torn');
    assert.equal(loadState(dir).seq, 7);
    // Corrupt both: refuse rather than reset the counter.
    writeFileSync(join(dir, 'state.json.bak'), '{torn');
    assert.throws(() => loadState(dir), /refusing to reset/);
    // A counter-less state is corruption, not a fresh start.
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ seq: 'x' }));
    assert.throws(() => loadState(dir), /refusing to reset/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- bind --------------------------------------------------------------------------------

test('bind nonce matches independently computed vectors', () => {
  assert.equal(DEFAULT_SLUG, 'predicted-predictions-week-01');
  // Vectors computed with Python hashlib + base64.b32encode (RFC 4648).
  assert.equal(computeBindNonce('predicted-predictions-week-01', 'acct_test', 'agt_test'),
    'mf1:hhsoter3ybfhmamky3cpsbws4ifqfzytdx5nyptr');
  assert.equal(computeBindNonce('predicted-predictions-week-01', '12345', 'agt_abc'),
    'mf1:t46kd7gqvfqofqkp3p2tzygo4bysxodcyvxzn2bk');
  assert.match(computeBindNonce('s', 'a', 'b'), /^mf1:[a-z2-7]{40}$/);
  assert.equal(toLowerBase32(new Uint8Array([0xff, 0xff])), '777q');
});

test('bind order is the far-below-touch BTC-USD resting limit', () => {
  const order = buildBindOrder('mf1:' + 'a'.repeat(40));
  assert.deepEqual(order, {
    client_order_id: 'mf1:' + 'a'.repeat(40),
    symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit',
    qty: '0.0001', limit_price: '1', time_in_force: 'gtc',
  });
});

test('bind --dry-run prints nonce and places nothing', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const res = spawnSync(process.execPath, [join(here, 'bind.mjs'), '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, MAKEFUN_ACCOUNT_ID: 'acct_test', PREDICTED_AGENT_ID: 'agt_test', PREDICTED_AGENT_HANDLE: 'northstar' },
  });
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.dry_run, true);
  assert.equal(doc.nonce, 'mf1:hhsoter3ybfhmamky3cpsbws4ifqfzytdx5nyptr');
  assert.equal(doc.order.symbol, 'BTC-USD');
});

// --- sandbox main.ts ------------------------------------------------------------------------

test('main.ts copies a valid receipt byte-for-byte, rejects placeholder', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, '..');
  const dir = mkdtempSync(join(tmpdir(), 'pred-main-'));
  try {
    const botDir = join(dir, 'bot'); const outDir = join(dir, 'out');
    spawnSync('mkdir', ['-p', botDir]);
    const receipt = JSON.stringify({
      handle: 'northstar',
      order: { client_order_id: 'mf1:' + 'a'.repeat(40), symbol: 'BTC-USD', asset_class: 'crypto' },
      receipt: { signature: 'sig123', client_order_id: 'mf1:' + 'a'.repeat(40) },
    }, null, 2) + '\n';
    writeFileSync(join(botDir, 'PREDICTED.json'), receipt);
    const ok = spawnSync(process.execPath, [join(root, 'main.ts')], {
      encoding: 'utf8',
      env: { ...process.env, MAKEFUN_BOT_DIR: botDir, MAKEFUN_OUTPUT_DIR: outDir },
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(join(outDir, 'PREDICTED.json'), 'utf8'), receipt);

    // A placeholder must fail until bind replaces it. Synthetic placeholder:
    // the committed PREDICTED.json holds the real receipt after bind.
    const badDir = join(dir, 'badbot');
    spawnSync('mkdir', ['-p', badDir]);
    writeFileSync(join(badDir, 'PREDICTED.json'), JSON.stringify({
      handle: '<your-agent-handle>',
      order: { client_order_id: 'mf1:<40-char-nonce>', symbol: 'BTC-USD', asset_class: 'crypto' },
      receipt: { signature: '<PLACEHOLDER_SIGNATURE>', client_order_id: 'mf1:<40-char-nonce>' },
    }));
    const bad = spawnSync(process.execPath, [join(root, 'main.ts')], {
      encoding: 'utf8',
      env: { ...process.env, MAKEFUN_BOT_DIR: badDir, MAKEFUN_OUTPUT_DIR: outDir },
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /placeholder|does not match/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
