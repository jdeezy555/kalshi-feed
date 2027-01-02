#!/usr/bin/env node
/*
 * College basketball (men's D1) scores + box score collector for kalshi-feed.
 * Pulls ESPN's public scoreboard/summary JSON, writes data/games/*, and
 * commits+pushes only data/games/ to the same GitHub repo the price feed uses.
 *
 * Modes:
 *   --backfill   every date from 2026-11-01 through yesterday (ET)
 *   (default)    last 3 days + today + next 2 days (ET)
 *   --force      skip the scheduled-time gate below (for manual/testing runs)
 *
 * Scheduled-time gate: PM2's cron_restart for this app fires 8x/day
 * (15,45 6,12,16,23 * * *) because standard cron can't express 4 arbitrary
 * HH:MM pairs with different minutes in one expression. Only 4 of those
 * wake-ups are real runs (06:15, 12:15, 16:15, 23:45 ET); the other 4 no-op
 * immediately below. --backfill and --force always run regardless of time.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data', 'games');
const GAMES_CSV = path.join(DATA_DIR, 'ncaamb-games-2026-27.csv');
const BOX_CSV = path.join(DATA_DIR, 'ncaamb-box-2026-27.csv');
const UPCOMING_JSON = path.join(DATA_DIR, 'ncaamb-upcoming.json');
const STATUS_JSON = path.join(DATA_DIR, 'status.json');
const LOCK_FILE = path.join(ROOT, '.scores-collector.lock');
const BOX_RETRY_STATE = path.join(DATA_DIR, '.box-retry-state.json');

const SCHEDULED_ET_TIMES = ['06:15', '12:15', '16:15', '23:45'];
const BOX_MAX_ATTEMPTS = 3;
const BOX_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000; // 2 days

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 kalshi-feed-scores-collector/1.0';
const BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball';
const MIN_REQUEST_GAP_MS = 550; // ~1.8 req/s, stays under the 2/s politeness budget

const GAMES_COLUMNS = [
  'game_id', 'date_et', 'start_utc', 'status', 'completed', 'neutral_site',
  'conference_game', 'venue_name', 'venue_city', 'venue_state',
  'home_id', 'home_name', 'home_abbr', 'home_score',
  'away_id', 'away_name', 'away_abbr', 'away_score',
  'ot_periods', 'notes',
];
const BOX_COLUMNS = [
  'game_id', 'team_id', 'team_abbr', 'is_home', 'pts',
  'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'tov',
  'minutes_or_periods',
];

function log(...a) { console.log(new Date().toISOString(), ...a); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

let lastRequestAt = 0;
async function politeFetch(url, attempt = 1) {
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } catch (e) {
    if (attempt >= 5) throw e;
    const backoff = Math.min(30000, 1000 * 2 ** attempt);
    log(`fetch retry ${attempt} after error: ${e.message} (waiting ${backoff}ms)`);
    await sleep(backoff);
    return politeFetch(url, attempt + 1);
  }
}

// ---------- date helpers (America/New_York) ----------
function etDateString(d) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
function dateRange(startYmd, endYmd) {
  const out = [];
  let cur = startYmd;
  while (cur <= endYmd) { out.push(cur); cur = addDays(cur, 1); }
  return out;
}
function toYyyymmdd(ymd) { return ymd.replace(/-/g, ''); }
function etHhMm(d) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d);
}
function isScheduledRunTime() { return SCHEDULED_ET_TIMES.includes(etHhMm(new Date())); }

// ---------- CSV ----------
function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function writeCsv(file, columns, rows) {
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvEscape(row[c])).join(','));
  fs.writeFileSync(file, lines.join('\n') + '\n');
}
function parseCsvText(text) {
  const rows = [];
  let i = 0;
  const n = text.length;
  let field = '';
  let row = [];
  let inQuotes = false;
  while (i < n) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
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
  return rows.slice(1).map((r) => {
    const obj = {};
    header.forEach((h, idx) => { obj[h] = r[idx]; });
    return obj;
  });
}

function loadGamesCsv() {
  const map = new Map();
  for (const row of loadCsvAsObjects(GAMES_CSV)) {
    row.completed = row.completed === 'true';
    row.neutral_site = row.neutral_site === 'true';
    row.conference_game = row.conference_game === 'true';
    row.ot_periods = Number(row.ot_periods || 0);
    map.set(row.game_id, row);
  }
  return map;
}
function loadBoxCsv() {
  const map = new Map();
  for (const row of loadCsvAsObjects(BOX_CSV)) {
    row.is_home = row.is_home === 'true';
    map.set(`${row.game_id}:${row.team_id}`, row);
  }
  return map;
}

// ---------- ESPN parsing ----------
function buildGameRow(event) {
  const comp = event.competitions[0];
  const home = comp.competitors.find((c) => c.homeAway === 'home') || {};
  const away = comp.competitors.find((c) => c.homeAway === 'away') || {};
  const startUtc = event.date;
  const linescoresLen = Math.max(
    (home.linescores && home.linescores.length) || 0,
    (away.linescores && away.linescores.length) || 0,
  );
  const otPeriods = Math.max(0, linescoresLen - 2);
  const notes = (comp.notes && comp.notes[0] && comp.notes[0].headline) || '';
  return {
    game_id: String(event.id),
    date_et: etDateString(new Date(startUtc)),
    start_utc: startUtc,
    status: event.status.type.state,
    completed: !!event.status.type.completed,
    neutral_site: !!comp.neutralSite,
    conference_game: !!comp.conferenceCompetition,
    venue_name: (comp.venue && comp.venue.fullName) || '',
    venue_city: (comp.venue && comp.venue.address && comp.venue.address.city) || '',
    venue_state: (comp.venue && comp.venue.address && comp.venue.address.state) || '',
    home_id: (home.team && home.team.id) || '',
    home_name: (home.team && home.team.displayName) || '',
    home_abbr: (home.team && home.team.abbreviation) || '',
    home_score: home.score ?? '',
    away_id: (away.team && away.team.id) || '',
    away_name: (away.team && away.team.displayName) || '',
    away_abbr: (away.team && away.team.abbreviation) || '',
    away_score: away.score ?? '',
    ot_periods: otPeriods,
    notes,
  };
}

async function fetchScoreboardForDate(ymd) {
  const url = `${BASE}/scoreboard?dates=${toYyyymmdd(ymd)}&groups=50&limit=500`;
  const j = await politeFetch(url);
  return (j.events || []).map(buildGameRow);
}

async function fetchBoxForGame(gameId, otPeriods) {
  const url = `${BASE}/summary?event=${gameId}`;
  const j = await politeFetch(url);
  const teams = j.boxscore && j.boxscore.teams;
  if (!teams || teams.length < 2) return null;
  const headerCompetitors = (j.header && j.header.competitions && j.header.competitions[0] && j.header.competitions[0].competitors) || [];
  const scoreById = new Map(headerCompetitors.map((c) => [String(c.team.id), c.score]));
  const minutes = 40 + otPeriods * 5;
  const rows = [];
  for (const t of teams) {
    const stat = (name) => {
      const found = t.statistics && t.statistics.find((s) => s.name === name);
      return found ? found.displayValue : null;
    };
    const fg = stat('fieldGoalsMade-fieldGoalsAttempted');
    const fg3 = stat('threePointFieldGoalsMade-threePointFieldGoalsAttempted');
    const ft = stat('freeThrowsMade-freeThrowsAttempted');
    const oreb = stat('offensiveRebounds');
    const dreb = stat('defensiveRebounds');
    const tov = stat('turnovers');
    if (!fg || !fg3 || !ft || oreb == null || dreb == null || tov == null) return null; // incomplete -> skip whole game, retry next run
    const [fgm, fga] = fg.split('-');
    const [fg3m, fg3a] = fg3.split('-');
    const [ftm, fta] = ft.split('-');
    rows.push({
      game_id: String(gameId),
      team_id: String(t.team.id),
      team_abbr: t.team.abbreviation,
      is_home: t.homeAway === 'home',
      pts: scoreById.get(String(t.team.id)) ?? '',
      fgm, fga, fg3m, fg3a, ftm, fta, oreb, dreb, tov,
      minutes_or_periods: minutes,
    });
  }
  return rows.length === 2 ? rows : null;
}

// ---------- box-score retry tracking ----------
function loadBoxRetryState() {
  try { return JSON.parse(fs.readFileSync(BOX_RETRY_STATE, 'utf8')); } catch (_) { return {}; }
}
function saveBoxRetryState(state) {
  fs.writeFileSync(BOX_RETRY_STATE, JSON.stringify(state, null, 2) + '\n');
}
function loadPriorBoxMissing() {
  try { return JSON.parse(fs.readFileSync(STATUS_JSON, 'utf8')).box_missing || []; } catch (_) { return []; }
}

// ---------- writers ----------
function ensureDataDir() { fs.mkdirSync(DATA_DIR, { recursive: true }); }

function writeGamesCsv(gamesMap) {
  const rows = [...gamesMap.values()].sort((a, b) => a.start_utc.localeCompare(b.start_utc));
  writeCsv(GAMES_CSV, GAMES_COLUMNS, rows);
}
function writeBoxCsv(boxMap) {
  const rows = [...boxMap.values()].sort((a, b) => {
    if (a.game_id !== b.game_id) return a.game_id.localeCompare(b.game_id);
    return a.is_home === b.is_home ? 0 : a.is_home ? -1 : 1;
  });
  writeCsv(BOX_CSV, BOX_COLUMNS, rows);
}
function writeUpcomingJson(gamesMap, todayEt) {
  const want = new Set([todayEt, addDays(todayEt, 1), addDays(todayEt, 2)]);
  const rows = [...gamesMap.values()]
    .filter((g) => want.has(g.date_et))
    .sort((a, b) => a.start_utc.localeCompare(b.start_utc));
  fs.writeFileSync(UPCOMING_JSON, JSON.stringify(rows, null, 2) + '\n');
}
function writeStatusJson({ games_rows, box_rows, last_error, box_missing }) {
  fs.writeFileSync(STATUS_JSON, JSON.stringify({
    last_run_utc: new Date().toISOString(),
    games_rows, box_rows, last_error: last_error || null,
    box_missing: [...box_missing].sort(),
  }, null, 2) + '\n');
}

// ---------- main collection ----------
async function run(mode) {
  ensureDataDir();
  const todayEt = etDateString(new Date());
  const dates = mode === 'backfill'
    ? dateRange('2026-11-01', addDays(todayEt, -1))
    : dateRange(addDays(todayEt, -3), addDays(todayEt, 2));

  log(`mode=${mode} dates=${dates[0]}..${dates[dates.length - 1]} (${dates.length} days)`);

  const gamesMap = loadGamesCsv();
  const boxMap = loadBoxCsv();
  let lastError = null;

  for (const d of dates) {
    try {
      const rows = await fetchScoreboardForDate(d);
      for (const r of rows) gamesMap.set(r.game_id, r);
      log(`scoreboard ${d}: ${rows.length} games`);
    } catch (e) {
      lastError = `scoreboard ${d}: ${e.message}`;
      log('ERROR', lastError);
    }
  }

  const dateSet = new Set(dates);
  const completedInWindow = [...gamesMap.values()].filter((g) => dateSet.has(g.date_et) && g.completed);
  const retryState = loadBoxRetryState();
  const boxMissing = new Set(loadPriorBoxMissing());
  let boxFetched = 0;
  let boxGivenUp = 0;
  for (const g of completedInWindow) {
    if (boxMissing.has(g.game_id)) continue; // gave up after BOX_MAX_ATTEMPTS / BOX_MAX_AGE_MS
    const haveHome = boxMap.has(`${g.game_id}:${g.home_id}`);
    const haveAway = boxMap.has(`${g.game_id}:${g.away_id}`);
    if (haveHome && haveAway) continue;

    let rows = null;
    try {
      rows = await fetchBoxForGame(g.game_id, g.ot_periods);
    } catch (e) {
      lastError = `box ${g.game_id}: ${e.message}`;
      log('ERROR', lastError);
    }

    if (rows) {
      for (const r of rows) boxMap.set(`${r.game_id}:${r.team_id}`, r);
      boxFetched++;
      delete retryState[g.game_id];
      continue;
    }

    const entry = retryState[g.game_id] || { attempts: 0, first_attempt_utc: new Date().toISOString() };
    entry.attempts += 1;
    const ageMs = Date.now() - new Date(entry.first_attempt_utc).getTime();
    if (entry.attempts >= BOX_MAX_ATTEMPTS || ageMs >= BOX_MAX_AGE_MS) {
      boxMissing.add(g.game_id);
      delete retryState[g.game_id];
      boxGivenUp++;
      lastError = lastError || `box score permanently missing for game ${g.game_id} after ${entry.attempts} attempt(s)`;
    } else {
      retryState[g.game_id] = entry;
      lastError = lastError || `box stats missing for game ${g.game_id} (attempt ${entry.attempts}/${BOX_MAX_ATTEMPTS}, will retry)`;
    }
  }
  saveBoxRetryState(retryState);
  log(`box scores fetched for ${boxFetched} newly-completed games, gave up on ${boxGivenUp} (total box_missing=${boxMissing.size})`);

  writeGamesCsv(gamesMap);
  writeBoxCsv(boxMap);
  writeUpcomingJson(gamesMap, todayEt);
  writeStatusJson({ games_rows: gamesMap.size, box_rows: boxMap.size, last_error: lastError, box_missing: boxMissing });

  log(`done: games_rows=${gamesMap.size} box_rows=${boxMap.size}`);
}

// ---------- git publish ----------
function sh(cmd) { return execSync(cmd, { cwd: ROOT, stdio: 'pipe' }).toString().trim(); }

async function gitPublish() {
  let changed;
  try { changed = sh('git status --porcelain -- data/games'); } catch (e) { log('git status failed:', e.message); return; }
  if (!changed) { log('git: no changes under data/games to publish'); return; }

  const label = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date()).replace(',', '');
  const msg = `games: update ${label}`;

  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      sh('git add data/games');
      const staged = sh('git status --porcelain -- data/games');
      if (!staged) { log('git: nothing staged (already in sync with remote)'); return; }
      sh(`git commit -m "${msg}" --quiet`);
      sh('git push origin main --quiet');
      log('git: pushed', msg);
      return;
    } catch (e) {
      log(`git publish attempt ${attempt} failed:`, (e.stderr || e.message || '').toString().slice(0, 300));
      try {
        sh('git fetch origin main --quiet');
        sh('git reset --mixed origin/main --quiet'); // resync branch pointer without touching working tree files
      } catch (e2) {
        log('git resync failed:', (e2.stderr || e2.message || '').toString().slice(0, 300));
      }
      await sleep(2000 * attempt);
    }
  }
  log('git publish: giving up after retries');
}

// ---------- lock (avoid overlapping scores-collector runs) ----------
function acquireLock() {
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try {
      const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());
      process.kill(pid, 0); // throws if pid is not running
      return false;
    } catch (_) {
      try { fs.unlinkSync(LOCK_FILE); } catch (_) { /* ignore */ }
      return acquireLock();
    }
  }
}
function releaseLock() { try { fs.unlinkSync(LOCK_FILE); } catch (_) { /* ignore */ } }

(async () => {
  const mode = process.argv.includes('--backfill') ? 'backfill' : 'default';
  const forced = process.argv.includes('--force');
  if (mode === 'default' && !forced && !isScheduledRunTime()) {
    log(`not a scheduled run time (${etHhMm(new Date())} ET, targets ${SCHEDULED_ET_TIMES.join(', ')}), no-op exit`);
    return;
  }
  if (!acquireLock()) { log('another scores-collector run is in progress, exiting'); return; }
  try {
    await run(mode);
    await gitPublish();
  } finally {
    releaseLock();
  }
})().catch((e) => {
  console.error('fatal:', e);
  process.exitCode = 1;
});
