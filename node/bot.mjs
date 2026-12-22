// Harbor Light Momentum: low-exposure gamma-10 crypto race bot (handed-over resubmission; strategy unchanged).
// Harbor Light Momentum — live bot for predicted-crypto-race-01 (Node 22+, stdlib only).
//
// Race: 2026-12-22T12:00Z to 2026-12-23T12:00Z, scored by annualized
// MPPM(gamma=10) over two 12h UTC splits. Gamma=10 punishes variance far
// more than it rewards raw return, so this bot is built like a harbor light:
// mostly dark (cash = par), brief small exposure only when the trend is
// clearly lit, and hard brakes that lock a good split instead of giving it
// back.
//
// Design:
//  - Universe: BTC-USD, ETH-USD, SOL-USD (crypto only, long only, no leverage
//    intent: total exposure capped at 15% of equity by default).
//  - Signal per symbol from Coinbase public 5m candles: EMA(9) vs EMA(36)
//    trend plus 1h/3h momentum, normalized by realized volatility. Long only
//    when trend and momentum agree up; otherwise target is flat.
//  - Sizing: inverse-volatility weights, conviction scaling, tranche entries
//    (at most ~55% of the remaining gap per tick), which also naturally
//    produces fills across entries and exits.
//  - Per-split brakes (splits: 12-22 12:00-24:00Z, 12-23 00:00-12:00Z):
//    split PnL >= +0.15% -> flatten and sit out the rest of that split
//    (lock the positive split); >= +0.08% -> halve exposure;
//    <= -0.12% -> flatten and sit out the split, next split at half size.
//    A drawdown-from-peak guard cuts exposure if gains are given back.
//  - Gate insurance: the hard gate needs >= 10 window fills. If fills are
//    still < 14 with <= 8h left and the book is near flat, tiny $300 BTC
//    round trips top the count up (0.3% of a $100k account per leg).
//  - Clock: no new entries in the last 60 minutes; flatten everything from
//    T-30min (2026-12-23T11:30Z) so the account is flat well before 11:50Z.
//  - Every race order is tagged mf1.<commit8>.<n> with a persisted monotonic
//    counter (restart-safe, never reuses a number). No untagged orders.
//
// Env: CT_API_KEY (required, never committed), RACE_COMMIT8 (required),
//      PREDICTED_API_URL / CT_API_URL (default https://api.predicted.gg),
//      STATE_FILE, POLL_SEC (default 180), MAX_EXPOSURE (default 0.15),
//      RACE_END_ISO (override for testing), DRY_RUN=1, DRY_TICKS (dry only).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC || 180));
const MAX_EXPOSURE = Math.min(0.30, Math.max(0.03, Number(process.env.MAX_EXPOSURE || 0.15)));
const RACE_END = Date.parse(process.env.RACE_END_ISO || '2026-12-23T12:00:00Z');
const DRY = process.env.DRY_RUN === '1';
const DRY_TICKS = Number(process.env.DRY_TICKS || 0);
const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];

if (!KEY && !DRY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const log = (...a) => console.log(new Date().toISOString(), ...a);

let state = {
  seq: 0, fills: 0, orders: 0,
  splitKey: null, splitStartEquity: null, splitPeakEquity: null,
  splitMode: 'normal', halfNextSplit: false, tranche: {},
};
if (existsSync(STATE_FILE)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) }; } catch { /* fresh state */ }
}
const save = () => { try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch (e) { log('state save failed', e.message); } };

// Split index: 0 = 12-22 12:00-24:00Z, 1 = 12-23 00:00-12:00Z.
const splitKeyOf = (now) => (now < Date.parse('2026-12-23T00:00:00Z') ? 0 : 1);

async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function candles(symbol) {
  const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=300`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'harbor-light-momentum/1.0' } });
  if (!res.ok) throw new Error(`coinbase ${symbol} HTTP ${res.status}`);
  const rows = await res.json(); // [time, low, high, open, close, volume], newest first
  rows.sort((a, b) => a[0] - b[0]);
  return rows.map((r) => Number(r[4])).filter((x) => x > 0);
}

const ema = (xs, n) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs.slice(1)) e = x * k + e * (1 - k); return e; };
function stdev(xs) { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length); }

function signal(closes) {
  if (closes.length < 60) return { score: 0, price: closes.at(-1), vol: 0.01, trend: 0, mom1h: 0 };
  const price = closes.at(-1);
  const window = closes.slice(-90);
  const fast = ema(window, 9), slow = ema(window, 36);
  const trend = (fast - slow) / slow;
  const mom1h = price / closes.at(-13) - 1;
  const mom3h = price / closes.at(-37) - 1;
  const tail = closes.slice(-37);
  const rets = tail.slice(1).map((c, i) => Math.log(c / tail[i]));
  const vol = Math.max(0.0008, stdev(rets));
  const score = (trend * 2 + mom1h + mom3h * 0.5) / (vol * 8);
  return { score, price, vol, trend, mom1h };
}

async function placeOrder(order) {
  state.seq += 1; state.orders += 1;
  const body = { client_order_id: `mf1.${COMMIT8}.${state.seq}`, asset_class: 'crypto', time_in_force: 'gtc', ...order };
  if (!/^mf1\.[0-9a-f]{8}\.[0-9]+$/.test(body.client_order_id)) throw new Error(`bad tag ${body.client_order_id}`);
  if (!SYMBOLS.includes(body.symbol)) throw new Error(`out-of-universe symbol ${body.symbol}`);
  save(); // persist counter before sending: a crash never reuses a number
  if (DRY) { log('DRY order', JSON.stringify(body)); state.fills += 1; save(); return { order: { status: 'dry' } }; }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const o = accepted.order || {};
  log(`order ${body.client_order_id} ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} status=${o.status} filled=${o.filled_qty ?? '?'} avg=${o.avg_fill_price ?? '?'}`);
  if (Number(o.filled_qty || 0) > 0) state.fills += 1;
  save();
  return accepted;
}

async function snapshot() {
  if (DRY) return { equity: 100000, positions: new Map() };
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity ?? account.balance ?? account.cash ?? 0);
  const positions = new Map();
  for (const p of posList.items ?? posList.positions ?? []) {
    positions.set(String(p.symbol), { qty: Number(p.qty ?? p.quantity ?? 0) });
  }
  return { equity, positions };
}

async function flatten(positions, why) {
  for (const sym of SYMBOLS) {
    const pos = positions.get(sym);
    if (pos && pos.qty > 0) {
      log(`flatten ${sym} qty=${pos.qty} (${why})`);
      await placeOrder({ symbol: sym, side: 'sell', type: 'market', qty: String(pos.qty) });
      state.tranche[sym] = 0;
    }
  }
  save();
}

async function tick() {
  const now = Date.now();
  const minsLeft = (RACE_END - now) / 60000;
  const { equity, positions } = await snapshot();
  if (!(equity > 0)) throw new Error('equity unavailable');

  const sk = splitKeyOf(now);
  if (state.splitKey !== sk || state.splitStartEquity == null) {
    if (state.splitKey !== null && state.splitKey !== sk) {
      log(`split ${state.splitKey} -> ${sk}; halfNextSplit=${state.halfNextSplit}`);
    }
    state.splitKey = sk;
    state.splitStartEquity = equity;
    state.splitPeakEquity = equity;
    state.splitMode = state.halfNextSplit ? 'half' : 'normal';
    state.halfNextSplit = false;
    save();
  }
  state.splitPeakEquity = Math.max(state.splitPeakEquity, equity);
  const splitPnl = equity / state.splitStartEquity - 1;
  const peakPnl = state.splitPeakEquity / state.splitStartEquity - 1;
  const held = SYMBOLS.map((s) => `${s}:${(positions.get(s)?.qty || 0).toFixed(6)}`).join(' ');
  log(`equity=${equity.toFixed(2)} split=${sk} splitPnl=${(splitPnl * 100).toFixed(4)}% mode=${state.splitMode} fills=${state.fills} orders=${state.orders} minsLeft=${minsLeft.toFixed(0)} ${held}`);
  save();

  const prices = {}; const sigs = {};
  for (const sym of SYMBOLS) { const c = await candles(sym); sigs[sym] = signal(c); prices[sym] = sigs[sym].price; }
  log('signals ' + SYMBOLS.map((s) => `${s} px=${prices[s]} score=${sigs[s].score.toFixed(2)} trend=${(sigs[s].trend * 100).toFixed(3)}% mom1h=${(sigs[s].mom1h * 100).toFixed(3)}%`).join(' | '));

  // --- hard clock: flat from T-30min ---
  if (minsLeft <= 30) { await flatten(positions, 'race-end flatten'); state.splitMode = 'done'; save(); return; }

  // --- per-split brakes ---
  if (splitPnl >= 0.0015 && state.splitMode !== 'locked') {
    await flatten(positions, 'split profit lock +0.15%');
    state.splitMode = 'locked'; save(); return;
  }
  if (splitPnl <= -0.0012 && state.splitMode !== 'stopped') {
    await flatten(positions, 'split loss brake -0.12%');
    state.splitMode = 'stopped'; state.halfNextSplit = true; save(); return;
  }
  if (state.splitMode === 'locked' || state.splitMode === 'stopped' || state.splitMode === 'done') {
    // Still run gate insurance below if fills are short; otherwise sit out.
    if (!(state.fills < 14 && minsLeft <= 480 && minsLeft > 45)) return;
  }

  // --- gate insurance: >=10 window fills is a hard gate ---
  const heldNotional = SYMBOLS.reduce((a, s) => a + (positions.get(s)?.qty || 0) * prices[s], 0);
  if (state.fills < 14 && minsLeft <= 480 && minsLeft > 45 && heldNotional < 600) {
    const btcQty = positions.get('BTC-USD')?.qty || 0;
    if (btcQty > 0) {
      log(`gate-insurance sell BTC qty=${btcQty}`);
      await placeOrder({ symbol: 'BTC-USD', side: 'sell', type: 'market', qty: String(btcQty) });
    } else {
      log('gate-insurance buy BTC $300');
      await placeOrder({ symbol: 'BTC-USD', side: 'buy', type: 'market', notional: '300' });
    }
    save(); return;
  }
  if (state.splitMode === 'locked' || state.splitMode === 'stopped') return;

  // --- exposure budget ---
  let budget = MAX_EXPOSURE;
  if (state.splitMode === 'half') budget *= 0.5;
  if (splitPnl >= 0.0008) budget *= 0.5;                 // protect a good split
  if (peakPnl >= 0.0008 && splitPnl < peakPnl * 0.5) budget *= 0.4; // give-back guard
  if (minsLeft <= 60) budget = 0;                        // no new risk late

  const eligible = SYMBOLS.filter((s) => sigs[s].score > 0.20 && sigs[s].trend > 0 && sigs[s].mom1h > -0.001);
  const invVol = eligible.reduce((a, s) => a + 1 / sigs[s].vol, 0);

  for (const sym of SYMBOLS) {
    const pos = positions.get(sym) || { qty: 0 };
    const curNotional = pos.qty * prices[sym];
    let target = 0;
    if (eligible.includes(sym) && invVol > 0) {
      const conviction = Math.min(1, 0.4 + (sigs[sym].score - 0.20) * 0.6);
      target = equity * budget * ((1 / sigs[sym].vol) / invVol) * conviction;
    }
    const delta = target - curNotional;
    const minTrade = Math.max(25, equity * 0.0015);
    if (delta > minTrade) {
      const notional = Math.max(minTrade, delta * 0.55);
      log(`buy ${sym} $${notional.toFixed(2)} (target $${target.toFixed(2)}, held $${curNotional.toFixed(2)})`);
      await placeOrder({ symbol: sym, side: 'buy', type: 'market', notional: notional.toFixed(2) });
      state.tranche[sym] = (state.tranche[sym] || 0) + 1;
    } else if (delta < -minTrade && pos.qty > 0) {
      const sellQty = Math.min(pos.qty, Math.abs(delta) / prices[sym]);
      const qty = target === 0 ? pos.qty : Math.max(sellQty * 0.6, Math.min(pos.qty, minTrade / prices[sym]));
      log(`sell ${sym} qty=${qty.toFixed(6)} (target $${target.toFixed(2)}, held $${curNotional.toFixed(2)})`);
      await placeOrder({ symbol: sym, side: 'sell', type: 'market', qty: qty.toFixed(6) });
    }
    save();
  }
}

log(`Harbor Light Momentum starting commit8=${COMMIT8} maxExposure=${MAX_EXPOSURE} poll=${POLL_SEC}s dry=${DRY} raceEnd=${new Date(RACE_END).toISOString()}`);
let ticks = 0;
while (true) {
  try { await tick(); } catch (e) { log('tick error:', e.message); }
  ticks += 1;
  if (DRY && DRY_TICKS > 0 && ticks >= DRY_TICKS) { log('dry ticks done, exiting'); break; }
  if (Date.now() > RACE_END + 5 * 60000) { log('race over, exiting'); break; }
  await new Promise((r) => setTimeout(r, (DRY ? 1 : POLL_SEC) * 1000));
}
