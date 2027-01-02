#!/usr/bin/env node
/*
 * One-off resumable retry: fills in last_candle_yes_bid/ask for every row in
 * data/nhl/kalshi-markets.csv and data/nhl/props/*.csv.gz that already has a
 * last_candle_ts (so the candle was found) but blank prices -- caused by a bug
 * in nhl-collector.js's dollarsToCents(last.yes_bid.close_dollars) call, which
 * only worked against the live /series/.../candlesticks endpoint. The
 * /historical/markets/.../candlesticks endpoint returns yes_bid.close /
 * yes_ask.close (same dollar-string format, different key), so every row
 * priced through the historical path came out with ts filled but bid/ask
 * blank. Already-fixed in nhl-collector.js; this script repairs past rows.
 *
 * Resumable: re-run picks up any row still missing a price (including ones
 * left blank because the API had no data in the 1-min window), and skips
 * every row that already has a price.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DATA_DIR = path.join('/home/trader/kalshi-feed', 'data', 'nhl');
const GAMES_CSV = path.join(DATA_DIR, 'games.csv');
const KALSHI_CSV = path.join(DATA_DIR, 'kalshi-markets.csv');
const PROPS_DIR = path.join(DATA_DIR, 'props');
const KALSHI_API = 'https://api.elections.kalshi.com/trade-api/v2';
const KALSHI_MIN_GAP_MS = 150;

const KALSHI_COLUMNS = ['series', 'ticker', 'event_ticker', 'game_id', 'yes_label', 'result', 'close_time', 'settled_at', 'last_candle_ts', 'last_candle_yes_bid', 'last_candle_yes_ask'];
const PROPS_COLUMNS = ['series', 'ticker', 'event_ticker', 'game_id', 'team_abbr', 'player_id', 'player_name', 'yes_label', 'result', 'close_time', 'settled_at', 'last_candle_ts', 'last_candle_yes_bid', 'last_candle_yes_ask'];

function log(...a) { console.log(new Date().toISOString(), ...a); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makePoliteFetch(minGapMs, headers) {
  let lastAt = 0;
  let queue = Promise.resolve();
  function takeTurn() {
    const turn = queue.then(async () => {
      const wait = lastAt + minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
    });
    queue = turn.catch(() => {});
    return turn;
  }
  return async function politeFetch(url, attempt = 1) {
    await takeTurn();
    try {
      const res = await fetch(url, { headers });
      if (res.status === 429) {
        if (attempt >= 6) throw new Error(`HTTP 429 for ${url} (gave up)`);
        await sleep(2000 * attempt);
        return politeFetch(url, attempt + 1);
      }
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (e) {
      if (attempt >= 5) throw e;
      const backoff = Math.min(30000, 1000 * 2 ** attempt);
      log(`fetch retry ${attempt} after error: ${e.message} (waiting ${backoff}ms)`);
      await sleep(backoff);
      return politeFetch(url, attempt + 1);
    }
  };
}
const kalshiFetch = makePoliteFetch(KALSHI_MIN_GAP_MS, { Accept: 'application/json' });

// ---------- CSV (same helpers as nhl-collector.js) ----------
function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function writeCsv(file, columns, rows) {
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvEscape(row[c])).join(','));
  fs.writeFileSync(file, lines.join('\n') + '\n');
}
function parseCsvText(text) {
  const rows = [];
  let i = 0; const n = text.length; let field = ''; let row = []; let inQuotes = false;
  while (i < n) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } inQuotes = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"') { inQuotes = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\n') { row.push(field); rows.push(row); field = ''; row = []; i++; continue; }
    if (c === '\r') { i++; continue; }
    field += c; i++;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
function loadCsvAsObjects(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return [];
  const rows = parseCsvText(text.trim());
  const header = rows[0];
  return rows.slice(1).map((r) => { const o = {}; header.forEach((h, idx) => { o[h] = r[idx]; }); return o; });
}
function loadCsvGz(file) {
  if (!fs.existsSync(file)) return [];
  const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  if (!text.trim()) return [];
  const rows = parseCsvText(text.trim());
  const header = rows[0];
  return rows.slice(1).map((r) => { const o = {}; header.forEach((h, idx) => { o[h] = r[idx]; }); return o; });
}
function writeCsvGz(file, columns, rows) {
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvEscape(row[c])).join(','));
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(lines.join('\n') + '\n')));
}

// ---------- candle parsing (fixed) ----------
function dollarsToCents(s) {
  if (s === null || s === undefined || s === '') return null;
  return Math.round(parseFloat(s) * 100);
}
function candleSideCents(side) {
  if (!side) return null;
  return dollarsToCents(side.close_dollars !== undefined ? side.close_dollars : side.close);
}

// We already know the exact end_period_ts from the first pass, so a single
// tight 1-min window per base (live, then historical) is enough -- no need
// to widen the lookback like the original fetch did.
async function fetchCandleAtTs(series, ticker, ts) {
  const bases = [`${KALSHI_API}/series/${series}/markets/${ticker}/candlesticks`, `${KALSHI_API}/historical/markets/${ticker}/candlesticks`];
  for (const base of bases) {
    const q = new URLSearchParams({ period_interval: '1', start_ts: String(ts - 60), end_ts: String(ts) });
    const j = await kalshiFetch(`${base}?${q.toString()}`);
    const cs = j && j.candlesticks;
    if (cs && cs.length) {
      const match = cs.find((c) => c.end_period_ts === ts) || cs[cs.length - 1];
      return { yes_bid: candleSideCents(match.yes_bid), yes_ask: candleSideCents(match.yes_ask) };
    }
  }
  return { yes_bid: null, yes_ask: null };
}

function needsRetry(row) {
  return !!row.last_candle_ts && row.last_candle_ts !== '' && (row.last_candle_yes_bid === '' || row.last_candle_yes_bid === undefined);
}

// Optional CLI filter: `node retry-nhl-candle-prices.js KXNHLGAME KXNHLSPREAD`
// limits the retry to just those series. No args = all series.
const seriesFilter = process.argv.slice(2);
function seriesMatches(row) { return seriesFilter.length === 0 || seriesFilter.includes(row.series); }

(async () => {
  if (seriesFilter.length) log(`series filter: ${seriesFilter.join(', ')}`);

  // ----- kalshi-markets.csv -----
  const kalshiRows = loadCsvAsObjects(KALSHI_CSV);
  const kalshiJobs = kalshiRows.filter((r) => needsRetry(r) && seriesMatches(r));

  // ----- props/*.csv.gz -----
  const propsSeasonEntries = new Map(); // season -> { rows, dirty }
  if (fs.existsSync(PROPS_DIR)) {
    for (const f of fs.readdirSync(PROPS_DIR)) {
      if (!f.endsWith('.csv.gz')) continue;
      const season = f.replace(/\.csv\.gz$/, '');
      propsSeasonEntries.set(season, { rows: loadCsvGz(path.join(PROPS_DIR, f)), dirty: false });
    }
  }
  const propsJobs = [];
  for (const [season, entry] of propsSeasonEntries) {
    for (const row of entry.rows) if (needsRetry(row) && seriesMatches(row)) propsJobs.push({ row, season });
  }

  const totalJobs = kalshiJobs.length + propsJobs.length;
  log(`kalshi-markets.csv: ${kalshiJobs.length} rows need price retry`);
  log(`props: ${propsJobs.length} rows need price retry (across ${propsSeasonEntries.size} season files)`);
  log(`total: ${totalJobs} rows to retry`);
  if (totalJobs === 0) { log('nothing to do'); return; }

  let done = 0;
  let filled = 0;
  const startTime = Date.now();
  let lastFlush = Date.now();
  const FLUSH_EVERY_MS = 120000;

  function flushKalshi() { writeCsv(KALSHI_CSV, KALSHI_COLUMNS, kalshiRows); }
  function flushProps() {
    for (const [season, entry] of propsSeasonEntries) {
      if (entry.dirty) { writeCsvGz(path.join(PROPS_DIR, `${season}.csv.gz`), PROPS_COLUMNS, entry.rows); entry.dirty = false; }
    }
  }
  function maybeFlush() {
    if (Date.now() - lastFlush >= FLUSH_EVERY_MS) { flushKalshi(); flushProps(); lastFlush = Date.now(); log('flush: wrote progress to disk'); }
  }
  function reportProgress() {
    if (done % 500 !== 0 && done !== totalJobs) return;
    const elapsedMs = Date.now() - startTime;
    const rate = done / elapsedMs; // jobs per ms
    const remaining = totalJobs - done;
    const etaMin = rate > 0 ? (remaining / rate / 60000) : 0;
    log(`progress: ${done}/${totalJobs} (${(done / totalJobs * 100).toFixed(1)}%), filled=${filled}, elapsed=${(elapsedMs / 60000).toFixed(1)}m, ETA=${etaMin.toFixed(1)}m`);
  }

  async function processRow(row) {
    const ts = Number(row.last_candle_ts);
    const candle = await fetchCandleAtTs(row.series, row.ticker, ts);
    if (candle.yes_bid !== null) { row.last_candle_yes_bid = candle.yes_bid; filled++; }
    if (candle.yes_ask !== null) row.last_candle_yes_ask = candle.yes_ask;
    done++;
    reportProgress();
    maybeFlush();
  }

  for (const row of kalshiJobs) await processRow(row);
  flushKalshi();
  log('kalshi-markets.csv: flushed final state');

  for (const job of propsJobs) {
    await processRow(job.row);
    propsSeasonEntries.get(job.season).dirty = true;
  }
  flushProps();
  log('props: flushed final state');

  log(`done: ${done} rows retried, ${filled} newly filled with a price, ${done - filled} still blank (no candle data in window)`);
})().catch((e) => {
  console.error('fatal:', e);
  process.exitCode = 1;
});
