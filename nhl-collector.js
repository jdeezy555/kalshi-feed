#!/usr/bin/env node
/*
 * NHL games/stats + Kalshi NHL market collector for kalshi-feed. Separate
 * process/data from kalshi-feed.js and scores-collector.js; writes only
 * data/nhl/ and commits+pushes only that directory to the same repo.
 *
 * Two phases, each under its own lock/files so they can run concurrently
 * from two different invocations (e.g. the 8am daily run vs. a multi-day
 * --backfill still churning through props):
 *  1. Stats phase (STATS_LOCK_FILE): walk the official schedule
 *     (api-web.nhle.com) from 2021-09-01 (covers all of season 2021-22
 *     onward) through today, fetch boxscore + right-rail + play-by-play for
 *     every regular-season or playoff game that's gone final, and write
 *     games.csv, team-game-stats.csv, goalie-game-stats.csv,
 *     skater-game-stats.csv and shots/<season>.csv.gz. Always runs.
 *  2. Kalshi/props phase (KALSHI_LOCK_FILE): page through every settled
 *     KXNHLGAME/KXNHLSPREAD/KXNHLTOTAL market plus the player-prop/
 *     team-total series (api.elections.kalshi.com), match each event to an
 *     NHL game id by date + teams, and record its result plus the yes
 *     bid/ask at the last 1-min candle before puck drop. Skipped (not
 *     blocked on) if another process already holds KALSHI_LOCK_FILE --
 *     --stats-only forces skipping it unconditionally.
 *
 * Resumable by construction: games/team-stats/goalie-stats/shots are each
 * keyed by game_id and loaded from disk at startup, so already-collected
 * games are skipped on the next run (whether that's tomorrow's scheduled
 * run or a manual rerun after this one got interrupted). Kalshi markets
 * already recorded (ticker already in kalshi-markets.csv with a resolved
 * game_id) are skipped too; previously-unmatched tickers are retried every
 * run in case the NHL side has since caught up. Props flush to disk and
 * push to GitHub every 2 minutes and after each prop series finishes, so an
 * interruption mid-series loses at most ~2 minutes of matching.
 *
 * Modes:
 *   --backfill    full schedule walk 2021-09-01 -> today (slow, one-time)
 *   (default)     schedule walk limited to the last 10 days -> today + 3
 *                 (fast, for the daily PM2 cron_restart), plus always
 *                 retries any game still not final regardless of age
 *   --force       skip the scheduled-time gate (for manual/testing runs)
 *   --stats-only  run only the stats phase; never touch kalshi-markets.csv
 *                 or props/ (for running alongside a long kalshi/props
 *                 backfill without waiting on its lock)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execSync } = require('child_process');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data', 'nhl');
const SHOTS_DIR = path.join(DATA_DIR, 'shots');
const GAMES_CSV = path.join(DATA_DIR, 'games.csv');
const TEAM_STATS_CSV = path.join(DATA_DIR, 'team-game-stats.csv');
const GOALIE_STATS_CSV = path.join(DATA_DIR, 'goalie-game-stats.csv');
const SKATER_STATS_CSV = path.join(DATA_DIR, 'skater-game-stats.csv');
const KALSHI_CSV = path.join(DATA_DIR, 'kalshi-markets.csv');
const PROPS_DIR = path.join(DATA_DIR, 'props');
const PROPS_UNMATCHED_CSV = path.join(PROPS_DIR, 'unmatched.csv');
const STATUS_JSON = path.join(DATA_DIR, 'status.json');
// Two locks, not one: the stats side (games/team/goalie/skater-stats/shots)
// and the kalshi side (kalshi-markets.csv + props) are protected separately
// so the fast daily stats refresh can run (and needs to run, every day)
// while a slow multi-day kalshi/props backfill is still holding its own lock.
const STATS_LOCK_FILE = path.join(ROOT, '.nhl-collector.lock');
const KALSHI_LOCK_FILE = path.join(ROOT, '.nhl-collector-kalshi.lock');

const SCHEDULED_ET_TIME = '08:00'; // after even the latest West-coast games have gone final
const BACKFILL_START = '2021-09-01';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 kalshi-feed-nhl-collector/1.0';
const NHL_API = 'https://api-web.nhle.com/v1';
const KALSHI_API = 'https://api.elections.kalshi.com/trade-api/v2';
const NHL_MIN_GAP_MS = 300;   // ~3.3 req/s to api-web.nhle.com
const KALSHI_MIN_GAP_MS = 150; // ~6.7 req/s to Kalshi's public market-data API

function log(...a) { console.log(new Date().toISOString(), ...a); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- rate-limited fetch helpers ----------
// A queue (not just a lastAt timestamp) so concurrent callers - e.g. the
// Promise.all of 3 endpoints per game in fetchGameDetail - actually get
// serialized minGapMs apart instead of racing on a stale timestamp.
function makePoliteFetch(minGapMs, headers) {
  let lastAt = 0;
  let queue = Promise.resolve();
  function takeTurn() {
    const turn = queue.then(async () => {
      const wait = lastAt + minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
    });
    queue = turn.catch(() => {}); // never let one caller's rejection jam the queue for the rest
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
      if (res.status === 404) return null; // game/market not found -> caller treats as absent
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
const nhlFetch = makePoliteFetch(NHL_MIN_GAP_MS, { 'User-Agent': UA, Accept: 'application/json' });
const kalshiFetch = makePoliteFetch(KALSHI_MIN_GAP_MS, { Accept: 'application/json' });

// ---------- date helpers ----------
function etHhMm(d) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}
function isScheduledRunTime() { return etHhMm(new Date()) === SCHEDULED_ET_TIME; }
function localDateOf(startUtcIso, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(startUtcIso));
}
function addDaysYmd(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
function todayYmd() { return new Date().toISOString().slice(0, 10); }

// ---------- CSV ----------
function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function writeCsv(file, columns, rows) {
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvEscape(row[c])).join(','));
  fs.mkdirSync(path.dirname(file), { recursive: true });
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
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(lines.join('\n') + '\n')));
}

// ---------- columns ----------
const GAMES_COLUMNS = ['game_id', 'season', 'game_type', 'start_utc', 'local_date', 'venue_timezone', 'away_abbr', 'home_abbr', 'away_score', 'home_score', 'game_state', 'ended_in'];
const TEAM_STATS_COLUMNS = ['game_id', 'team_abbr', 'is_home', 'sog', 'faceoff_win_pct', 'pp_goals', 'pp_opportunities', 'pp_pct', 'pim', 'hits', 'blocked_shots', 'giveaways', 'takeaways'];
const GOALIE_STATS_COLUMNS = ['game_id', 'team_abbr', 'player_id', 'name', 'starter', 'decision', 'shots_against', 'saves', 'save_pct', 'goals_against', 'toi'];
const SKATER_STATS_COLUMNS = ['game_id', 'team_abbr', 'player_id', 'name', 'position', 'goals', 'assists', 'points', 'sog', 'pp_goals', 'toi'];
const SHOT_COLUMNS = ['game_id', 'period', 'period_type', 'time_in_period', 'event_type', 'team_abbr', 'x', 'y', 'zone', 'shot_type', 'shooting_player_id', 'goalie_in_net_id', 'blocking_player_id', 'away_score', 'home_score'];
const KALSHI_COLUMNS = ['series', 'ticker', 'event_ticker', 'game_id', 'yes_label', 'result', 'close_time', 'settled_at', 'last_candle_ts', 'last_candle_yes_bid', 'last_candle_yes_ask'];
const PROPS_COLUMNS = ['series', 'ticker', 'event_ticker', 'game_id', 'team_abbr', 'player_id', 'player_name', 'yes_label', 'result', 'close_time', 'settled_at', 'last_candle_ts', 'last_candle_yes_bid', 'last_candle_yes_ask'];
const PROP_SERIES = ['KXNHLSAVE', 'KXNHLPTS', 'KXNHLAST', 'KXNHLTEAMTOTAL', 'KXNHLGOAL'];

// ---------- NHL season label (matches kalshi-feed.js's nba/ncaamb/nhl convention) ----------
function seasonLabel(nhlSeasonInt) {
  const startYear = Math.floor(nhlSeasonInt / 10000);
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

// ---------- NHL: schedule walk ----------
async function walkSchedule(startYmd, endYmd, gamesMap) {
  let cur = startYmd;
  let weeks = 0;
  while (cur <= endYmd) {
    const j = await nhlFetch(`${NHL_API}/schedule/${cur}`);
    weeks++;
    if (j && j.gameWeek) {
      for (const day of j.gameWeek) {
        for (const g of day.games || []) {
          if (g.gameType !== 2 && g.gameType !== 3) continue; // skip preseason
          const tz = g.venueTimezone || 'America/New_York';
          gamesMap.set(String(g.id), {
            game_id: String(g.id),
            season: seasonLabel(g.season),
            game_type: g.gameType === 3 ? 'playoff' : 'regular',
            start_utc: g.startTimeUTC,
            local_date: localDateOf(g.startTimeUTC, tz),
            venue_timezone: tz,
            away_abbr: g.awayTeam.abbrev,
            home_abbr: g.homeTeam.abbrev,
            away_score: g.awayTeam.score ?? '',
            home_score: g.homeTeam.score ?? '',
            game_state: g.gameState,
            ended_in: (g.gameOutcome && g.gameOutcome.lastPeriodType) || (gamesMap.get(String(g.id)) || {}).ended_in || '',
          });
        }
      }
    }
    if (!j || !j.nextStartDate || j.nextStartDate <= cur) break; // safety against an unexpected non-advancing response
    cur = j.nextStartDate;
  }
  log(`schedule walk ${startYmd}..${endYmd}: ${weeks} week-requests`);
}

// ---------- NHL: per-game detail (boxscore + right-rail + play-by-play) ----------
function rrCategory(teamGameStats, name) {
  const f = teamGameStats.find((c) => c.category === name);
  return f || null;
}
function splitFraction(s) {
  if (typeof s !== 'string' || !s.includes('/')) return [null, null];
  const [a, b] = s.split('/');
  return [Number(a), Number(b)];
}

async function fetchGameDetail(gameId) {
  const [box, rail, pbp] = await Promise.all([
    nhlFetch(`${NHL_API}/gamecenter/${gameId}/boxscore`),
    nhlFetch(`${NHL_API}/gamecenter/${gameId}/right-rail`),
    nhlFetch(`${NHL_API}/gamecenter/${gameId}/play-by-play`),
  ]);
  if (!box || !rail || !pbp) return null;

  // team stats
  const tgs = rail.teamGameStats || [];
  const sog = rrCategory(tgs, 'sog');
  const faceoff = rrCategory(tgs, 'faceoffWinningPctg');
  const pp = rrCategory(tgs, 'powerPlay');
  const ppPct = rrCategory(tgs, 'powerPlayPctg');
  const pim = rrCategory(tgs, 'pim');
  const hits = rrCategory(tgs, 'hits');
  const blocked = rrCategory(tgs, 'blockedShots');
  const give = rrCategory(tgs, 'giveaways');
  const take = rrCategory(tgs, 'takeaways');
  const [awayPpGoals, awayPpOpp] = splitFraction(pp ? pp.awayValue : null);
  const [homePpGoals, homePpOpp] = splitFraction(pp ? pp.homeValue : null);

  const teamStats = [
    {
      game_id: String(gameId), team_abbr: box.awayTeam.abbrev, is_home: false,
      sog: sog ? sog.awayValue : null, faceoff_win_pct: faceoff ? faceoff.awayValue : null,
      pp_goals: awayPpGoals, pp_opportunities: awayPpOpp, pp_pct: ppPct ? ppPct.awayValue : null,
      pim: pim ? pim.awayValue : null, hits: hits ? hits.awayValue : null,
      blocked_shots: blocked ? blocked.awayValue : null, giveaways: give ? give.awayValue : null,
      takeaways: take ? take.awayValue : null,
    },
    {
      game_id: String(gameId), team_abbr: box.homeTeam.abbrev, is_home: true,
      sog: sog ? sog.homeValue : null, faceoff_win_pct: faceoff ? faceoff.homeValue : null,
      pp_goals: homePpGoals, pp_opportunities: homePpOpp, pp_pct: ppPct ? ppPct.homeValue : null,
      pim: pim ? pim.homeValue : null, hits: hits ? hits.homeValue : null,
      blocked_shots: blocked ? blocked.homeValue : null, giveaways: give ? give.homeValue : null,
      takeaways: take ? take.homeValue : null,
    },
  ];

  // goalie stats
  const goalieStats = [];
  const pbs = box.playerByGameStats || {};
  for (const side of ['awayTeam', 'homeTeam']) {
    const teamAbbr = box[side].abbrev;
    for (const g of (pbs[side] && pbs[side].goalies) || []) {
      goalieStats.push({
        game_id: String(gameId), team_abbr: teamAbbr, player_id: g.playerId,
        name: g.name && g.name.default, starter: !!g.starter, decision: g.decision || '',
        shots_against: g.shotsAgainst ?? null, saves: g.saves ?? null,
        save_pct: g.savePctg ?? null, goals_against: g.goalsAgainst ?? null, toi: g.toi || '',
      });
    }
  }

  // skater stats (forwards + defense)
  const skaterStats = [];
  for (const side of ['awayTeam', 'homeTeam']) {
    const teamAbbr = box[side].abbrev;
    const skaters = [...((pbs[side] && pbs[side].forwards) || []), ...((pbs[side] && pbs[side].defense) || [])];
    for (const p of skaters) {
      skaterStats.push({
        game_id: String(gameId), team_abbr: teamAbbr, player_id: p.playerId,
        name: p.name && p.name.default, position: p.position || '',
        goals: p.goals ?? null, assists: p.assists ?? null, points: p.points ?? null,
        sog: p.sog ?? null, pp_goals: p.powerPlayGoals ?? null, toi: p.toi || '',
      });
    }
  }

  // shot events from play-by-play
  const SHOT_TYPES = new Set(['shot-on-goal', 'missed-shot', 'blocked-shot', 'goal']);
  const teamIdToAbbr = { [box.awayTeam.id]: box.awayTeam.abbrev, [box.homeTeam.id]: box.homeTeam.abbrev };
  const shots = [];
  for (const p of pbp.plays || []) {
    if (!SHOT_TYPES.has(p.typeDescKey)) continue;
    const d = p.details || {};
    shots.push({
      game_id: String(gameId),
      period: p.periodDescriptor ? p.periodDescriptor.number : null,
      period_type: p.periodDescriptor ? p.periodDescriptor.periodType : '',
      time_in_period: p.timeInPeriod || '',
      event_type: p.typeDescKey,
      team_abbr: teamIdToAbbr[d.eventOwnerTeamId] || '',
      x: d.xCoord ?? null, y: d.yCoord ?? null, zone: d.zoneCode || '',
      shot_type: d.shotType || '',
      shooting_player_id: d.shootingPlayerId || d.scoringPlayerId || null,
      goalie_in_net_id: d.goalieInNetId ?? null,
      blocking_player_id: d.blockingPlayerId ?? null,
      away_score: d.awayScore ?? '', home_score: d.homeScore ?? '',
    });
  }

  const endedIn = (pbp.gameOutcome && pbp.gameOutcome.lastPeriodType) || '';
  return { teamStats, goalieStats, skaterStats, shots, finalAway: box.awayTeam.score, finalHome: box.homeTeam.score, gameState: box.gameState, endedIn };
}

// ---------- Kalshi: event-ticker -> NHL game id matching ----------
const KALSHI_TO_NHL_ABBR = { NJ: 'NJD', TB: 'TBL', LA: 'LAK', SJ: 'SJS' };
const KALSHI_CODES = new Set(['ANA', 'BOS', 'BUF', 'CAR', 'CBJ', 'CGY', 'CHI', 'COL', 'DAL', 'DET', 'EDM', 'FLA', 'MIN', 'MTL', 'NSH', 'NYI', 'NYR', 'OTT', 'PHI', 'PIT', 'SEA', 'STL', 'TOR', 'UTA', 'VAN', 'VGK', 'WPG', 'WSH', 'NJ', 'TB', 'LA', 'SJ']);
const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

function parseKalshiEventTicker(series, eventTicker) {
  const rest = eventTicker.slice(series.length + 1); // strip "KXNHLGAME-" etc
  const m = rest.match(/^(\d{2})([A-Z]{3})(\d{2})([A-Z]+)$/);
  if (!m) return null;
  const [, yy, monAbbr, dd, teams] = m;
  const mm = MONTHS[monAbbr];
  if (!mm) return null;
  const date = `20${yy}-${mm}-${dd}`;
  const matches = [];
  for (const awayLen of [2, 3]) {
    const homeLen = teams.length - awayLen;
    if (homeLen !== 2 && homeLen !== 3) continue;
    const away = teams.slice(0, awayLen);
    const home = teams.slice(awayLen);
    if (KALSHI_CODES.has(away) && KALSHI_CODES.has(home)) {
      matches.push({ date, away: KALSHI_TO_NHL_ABBR[away] || away, home: KALSHI_TO_NHL_ABBR[home] || home });
    }
  }
  return matches.length === 1 ? matches[0] : null; // ambiguous or no split -> unmatched, don't guess
}

function buildGameIndex(gamesMap) {
  const idx = new Map();
  for (const g of gamesMap.values()) idx.set(`${g.local_date}|${g.away_abbr}|${g.home_abbr}`, g.game_id);
  return idx;
}

function matchEventToGame(series, eventTicker, gameIndex) {
  const parsed = parseKalshiEventTicker(series, eventTicker);
  if (!parsed) return null;
  for (const dOffset of [0, -1, 1]) { // small fallback for venue-timezone date edge cases
    const d = dOffset === 0 ? parsed.date : addDaysYmd(parsed.date, dOffset);
    const hit = gameIndex.get(`${d}|${parsed.away}|${parsed.home}`);
    if (hit) return hit;
  }
  return null;
}

// ---------- Kalshi: prop-ticker -> team/player matching ----------
// Prop/team-total tickers append a market-specific suffix to the event ticker,
// e.g. "KXNHLGOAL-26DEC26CBJWSH-CBJKJOHNSON91-3" (team + first-initial+lastname
// + sweater number + "-" + threshold) or "KXNHLTEAMTOTAL-26DEC28SJWPG-WPG6"
// (team + threshold, no player). Tries both 2- and 3-letter team-code prefixes
// (KALSHI_CODES has both, for the 4 teams Kalshi abbreviates to 2 letters) and
// only accepts a split if exactly one produces a remainder matching `remainderRe`
// -- ambiguous or no split at all means "don't guess", same philosophy as
// matchEventToGame.
function parseTeamPrefix(str, remainderRe) {
  const candidates = [];
  for (const len of [2, 3]) {
    const code = str.slice(0, len);
    const remainder = str.slice(len);
    if (KALSHI_CODES.has(code) && remainderRe.test(remainder)) candidates.push({ code, remainder });
  }
  return candidates.length === 1 ? candidates[0] : null;
}

// Boxscore player names (e.g. "K. Johnson") already use the same
// first-initial+lastname abbreviation Kalshi embeds in prop tickers, so
// matching is: team_abbr + name (stripped of ". ") -> unique skater/goalie row
// for that game. Built once per run from skater/goalie-game-stats rows;
// a collision (two players on the same team in the same game sharing a
// name-key) maps to null so it's treated as unmatched rather than guessed.
function buildNameIndex(rows) {
  const idx = new Map();
  for (const r of rows) {
    const key = `${r.game_id}|${r.team_abbr}|${String(r.name || '').replace(/[.\s]/g, '').toUpperCase()}`;
    idx.set(key, idx.has(key) ? null : r);
  }
  return idx;
}

// Resolves a settled prop/team-total market to a game id, team, and (for
// player props) a player. Returns null if the event doesn't match a known
// game, or the team/player suffix can't be parsed unambiguously.
function matchPropMarket(series, eventTicker, ticker, gameIndex, skaterNameIndex, goalieNameIndex) {
  const gid = matchEventToGame(series, eventTicker, gameIndex);
  if (!gid) return null;
  const rest = ticker.slice(eventTicker.length + 1);
  if (series === 'KXNHLTEAMTOTAL') {
    const parsed = parseTeamPrefix(rest, /^\d+$/);
    if (!parsed) return null;
    return { game_id: gid, team_abbr: KALSHI_TO_NHL_ABBR[parsed.code] || parsed.code, player_id: '', player_name: '' };
  }
  const dash = rest.lastIndexOf('-');
  const playerPart = dash >= 0 ? rest.slice(0, dash) : rest;
  const parsedTeam = parseTeamPrefix(playerPart, /^[A-Z]+\d+$/);
  if (!parsedTeam) return null;
  const team = KALSHI_TO_NHL_ABBR[parsedTeam.code] || parsedTeam.code;
  const m = parsedTeam.remainder.match(/^([A-Z]+)(\d+)$/);
  if (!m) return null;
  const nameIndex = series === 'KXNHLSAVE' ? goalieNameIndex : skaterNameIndex;
  const row = nameIndex.get(`${gid}|${team}|${m[1]}`);
  if (!row) return null; // no match, or ambiguous (collision -> null) -- never guess
  return { game_id: gid, team_abbr: team, player_id: row.player_id, player_name: row.name };
}

// ---------- Kalshi: settled markets + candlesticks ----------
// Live /markets only retains settled markets back to a moving cutoff
// (GET /historical/cutoff); anything older is only visible via
// /historical/markets, which (confirmed empirically) ignores min_close_ts/
// max_close_ts, so it's paged in full every run -- cheap (a handful of pages
// per series) and naturally resumable since callers dedup by ticker.
async function fetchSettledMarkets(series) {
  const out = [];
  let cursor = '';
  do {
    const q = new URLSearchParams({ series_ticker: series, status: 'settled', limit: '1000', min_close_ts: '0' });
    if (cursor) q.set('cursor', cursor);
    const j = await kalshiFetch(`${KALSHI_API}/markets?${q.toString()}`);
    if (!j) break;
    out.push(...(j.markets || []));
    cursor = j.cursor || '';
  } while (cursor);
  return out;
}

async function fetchHistoricalSettledMarkets(series) {
  const out = [];
  let cursor = '';
  do {
    const q = new URLSearchParams({ series_ticker: series, limit: '1000' });
    if (cursor) q.set('cursor', cursor);
    const j = await kalshiFetch(`${KALSHI_API}/historical/markets?${q.toString()}`);
    if (!j) break;
    out.push(...(j.markets || []).filter((m) => m.result === 'yes' || m.result === 'no'));
    cursor = j.cursor || '';
  } while (cursor);
  return out;
}

async function fetchAllSettledMarkets(series) {
  const [live, historical] = await Promise.all([fetchSettledMarkets(series), fetchHistoricalSettledMarkets(series)]);
  const byTicker = new Map();
  for (const m of historical) byTicker.set(m.ticker, m);
  for (const m of live) byTicker.set(m.ticker, m); // live wins on overlap near the cutoff boundary
  return [...byTicker.values()];
}

// cents, to match the integer 0-100 convention used everywhere else in this repo
function dollarsToCents(s) {
  if (s === null || s === undefined || s === '') return null;
  return Math.round(parseFloat(s) * 100);
}

// Live /series/.../candlesticks ticks use close_dollars; /historical/markets/.../candlesticks
// ticks use close (same dollar-string format, different key) -- confirmed empirically.
function candleSideCents(side) {
  if (!side) return null;
  return dollarsToCents(side.close_dollars !== undefined ? side.close_dollars : side.close);
}

// GET /historical/cutoff -- market_settled_ts is the moving boundary before
// which a market's data (including candlesticks) has fallen off the live
// /series/.../candlesticks endpoint and is only available via
// /historical/markets/.../candlesticks. Fetched once per run, not per market.
async function fetchHistoricalCutoffTs() {
  const j = await kalshiFetch(`${KALSHI_API}/historical/cutoff`);
  return j && j.market_settled_ts ? Math.floor(new Date(j.market_settled_ts).getTime() / 1000) : null;
}

async function tryCandlesticks(base, ts, lookbackMins) {
  for (const lookbackMin of lookbackMins) {
    const q = new URLSearchParams({ period_interval: '1', start_ts: String(ts - lookbackMin * 60), end_ts: String(ts) });
    const j = await kalshiFetch(`${base}?${q.toString()}`);
    const cs = j && j.candlesticks;
    if (cs && cs.length) {
      const last = cs[cs.length - 1];
      return { ts: last.end_period_ts, yes_bid: candleSideCents(last.yes_bid), yes_ask: candleSideCents(last.yes_ask) };
    }
  }
  return null;
}

// cutoffTs lets us skip straight to the endpoint that actually has the data
// instead of probing both: puck drops well before the cutoff are definitely
// off the live endpoint, so go straight to /historical/markets/.../candlesticks
// with one generous 24h window (no need to widen 60->360->1440, since we
// already know roughly where the data lives). Puck drops at/after the cutoff
// still try the live endpoint first (with the widening probe, since there
// are far fewer of these and correctness matters more than request count),
// falling back to historical only if live has nothing.
async function lastCandleBeforePuckDrop(series, ticker, puckDropIso, cutoffTs) {
  const puckDropTs = Math.floor(new Date(puckDropIso).getTime() / 1000);
  const liveBase = `${KALSHI_API}/series/${series}/markets/${ticker}/candlesticks`;
  const historicalBase = `${KALSHI_API}/historical/markets/${ticker}/candlesticks`;
  let hit;
  if (cutoffTs != null && puckDropTs < cutoffTs) {
    hit = (await tryCandlesticks(historicalBase, puckDropTs, [1440])) || (await tryCandlesticks(liveBase, puckDropTs, [1440]));
  } else {
    hit = (await tryCandlesticks(liveBase, puckDropTs, [60, 360, 1440])) || (await tryCandlesticks(historicalBase, puckDropTs, [1440]));
  }
  return hit || { ts: null, yes_bid: null, yes_ask: null };
}

// ---------- lock ----------
function acquireLock(lockFile) {
  try {
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try {
      const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      process.kill(pid, 0);
      return false;
    } catch (_) {
      try { fs.unlinkSync(lockFile); } catch (_) { /* ignore */ }
      return acquireLock(lockFile);
    }
  }
}
function releaseLock(lockFile) { try { fs.unlinkSync(lockFile); } catch (_) { /* ignore */ } }

// ---------- git publish ----------
function sh(cmd) { return execSync(cmd, { cwd: ROOT, stdio: 'pipe' }).toString().trim(); }
async function gitPublish() {
  let changed;
  try { changed = sh('git status --porcelain -- data/nhl'); } catch (e) { log('git status failed:', e.message); return; }
  if (!changed) { log('git: no changes under data/nhl to publish'); return; }
  const label = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).replace(',', '');
  const msg = `nhl: update ${label}`;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      sh('git add data/nhl');
      const staged = sh('git status --porcelain -- data/nhl');
      if (!staged) { log('git: nothing staged (already in sync with remote)'); return; }
      sh(`git commit -m "${msg}" --quiet`);
      sh('git push origin main --quiet');
      log('git: pushed', msg);
      return;
    } catch (e) {
      log(`git publish attempt ${attempt} failed:`, (e.stderr || e.message || '').toString().slice(0, 300));
      try { sh('git fetch origin main --quiet'); sh('git reset --mixed origin/main --quiet'); } catch (e2) {
        log('git resync failed:', (e2.stderr || e2.message || '').toString().slice(0, 300));
      }
      await sleep(2000 * attempt);
    }
  }
  log('git publish: giving up after retries');
}

// ---------- main ----------
// Merge-writes status.json so the stats phase and the kalshi/props phase
// (which may run minutes or days apart, from different invocations) each
// update their own keys without clobbering whatever the other last wrote.
function mergeStatus(partial) {
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(STATUS_JSON, 'utf8')); } catch (_) { /* first run, or corrupt -- start fresh */ }
  fs.writeFileSync(STATUS_JSON, JSON.stringify({ ...existing, ...partial }, null, 2) + '\n');
}

// ---------- stats phase: games/team/goalie/skater-stats/shots only -----------
// Writes only GAMES_CSV/TEAM_STATS_CSV/GOALIE_STATS_CSV/SKATER_STATS_CSV/
// shots/*.csv.gz -- never touches KALSHI_CSV or anything under PROPS_DIR, so
// it's safe to run (under STATS_LOCK_FILE) concurrently with a kalshi/props
// phase (under KALSHI_LOCK_FILE) running in another process.
async function runStatsPhase(mode) {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // ----- load existing state (resumability) -----
  const gamesMap = new Map();
  for (const row of loadCsvAsObjects(GAMES_CSV)) gamesMap.set(row.game_id, row);
  const teamStatsHave = new Set(); // game_id -> has both teams' stats
  const teamStatsCount = new Map();
  for (const row of loadCsvAsObjects(TEAM_STATS_CSV)) teamStatsCount.set(row.game_id, (teamStatsCount.get(row.game_id) || 0) + 1);
  for (const [gid, n] of teamStatsCount) if (n >= 2) teamStatsHave.add(gid);
  const goalieStatsHave = new Set();
  for (const row of loadCsvAsObjects(GOALIE_STATS_CSV)) goalieStatsHave.add(row.game_id);
  const skaterStatsHave = new Set();
  for (const row of loadCsvAsObjects(SKATER_STATS_CSV)) skaterStatsHave.add(row.game_id);

  const teamStatsRows = loadCsvAsObjects(TEAM_STATS_CSV);
  const goalieStatsRows = loadCsvAsObjects(GOALIE_STATS_CSV);
  const skaterStatsRows = loadCsvAsObjects(SKATER_STATS_CSV);

  // shots: loaded per-season, lazily, since each season is its own gz file
  const shotsBySeasonLoaded = new Map(); // season -> { rows, gameIdsHave: Set }
  function loadShotsSeason(season) {
    if (shotsBySeasonLoaded.has(season)) return shotsBySeasonLoaded.get(season);
    const file = path.join(SHOTS_DIR, `${season}.csv.gz`);
    const rows = loadCsvGz(file);
    const gameIdsHave = new Set(rows.map((r) => r.game_id));
    const entry = { rows, gameIdsHave, dirty: false };
    shotsBySeasonLoaded.set(season, entry);
    return entry;
  }

  // ----- schedule walk -----
  const todayEt = todayYmd();
  if (mode === 'backfill') {
    await walkSchedule(BACKFILL_START, todayEt, gamesMap);
  } else {
    await walkSchedule(addDaysYmd(todayEt, -10), addDaysYmd(todayEt, 3), gamesMap);
  }

  // ----- figure out which games still need stats collection -----
  // Any game whose own row says not final yet gets retried regardless of age
  // (covers postponements/late box-score availability), plus every game
  // missing team stats, goalie stats, or shots for its season.
  const needsDetail = [];
  for (const g of gamesMap.values()) {
    const haveTeam = teamStatsHave.has(g.game_id);
    const haveGoalie = goalieStatsHave.has(g.game_id);
    const haveSkater = skaterStatsHave.has(g.game_id);
    const shotsEntry = loadShotsSeason(g.season);
    const haveShots = shotsEntry.gameIdsHave.has(g.game_id);
    if (g.game_state !== 'OFF' || !haveTeam || !haveGoalie || !haveSkater || !haveShots) needsDetail.push(g);
  }
  log(`games tracked: ${gamesMap.size}, needing detail fetch/recheck: ${needsDetail.length}`);

  let detailFetched = 0;
  let detailFailed = 0;
  let lastFlush = Date.now();
  const FLUSH_EVERY_MS = 120000;

  function flushAll() {
    writeCsv(GAMES_CSV, GAMES_COLUMNS, [...gamesMap.values()].sort((a, b) => a.start_utc.localeCompare(b.start_utc)));
    writeCsv(TEAM_STATS_CSV, TEAM_STATS_COLUMNS, teamStatsRows);
    writeCsv(GOALIE_STATS_CSV, GOALIE_STATS_COLUMNS, goalieStatsRows);
    writeCsv(SKATER_STATS_CSV, SKATER_STATS_COLUMNS, skaterStatsRows);
    for (const [season, entry] of shotsBySeasonLoaded) {
      if (entry.dirty) {
        writeCsvGz(path.join(SHOTS_DIR, `${season}.csv.gz`), SHOT_COLUMNS, entry.rows);
        entry.dirty = false;
      }
    }
    log('flush: wrote games/team-stats/goalie-stats/skater-stats/shots to disk');
  }

  for (const g of needsDetail) {
    let detail = null;
    try {
      detail = await fetchGameDetail(g.game_id);
    } catch (e) {
      log(`ERROR fetching detail for game ${g.game_id}:`, e.message);
    }
    if (!detail || detail.gameState !== 'OFF') {
      if (!detail) detailFailed++;
      continue; // game hasn't finished yet or fetch failed; leave for next run
    }
    g.away_score = detail.finalAway;
    g.home_score = detail.finalHome;
    g.game_state = detail.gameState;
    g.ended_in = detail.endedIn || g.ended_in;

    // upsert team stats (remove any stale rows for this game first)
    for (let i = teamStatsRows.length - 1; i >= 0; i--) if (teamStatsRows[i].game_id === g.game_id) teamStatsRows.splice(i, 1);
    teamStatsRows.push(...detail.teamStats);

    for (let i = goalieStatsRows.length - 1; i >= 0; i--) if (goalieStatsRows[i].game_id === g.game_id) goalieStatsRows.splice(i, 1);
    goalieStatsRows.push(...detail.goalieStats);

    for (let i = skaterStatsRows.length - 1; i >= 0; i--) if (skaterStatsRows[i].game_id === g.game_id) skaterStatsRows.splice(i, 1);
    skaterStatsRows.push(...detail.skaterStats);

    const shotsEntry = loadShotsSeason(g.season);
    if (!shotsEntry.gameIdsHave.has(g.game_id)) {
      shotsEntry.rows.push(...detail.shots);
      shotsEntry.gameIdsHave.add(g.game_id);
      shotsEntry.dirty = true;
    }

    detailFetched++;
    if (Date.now() - lastFlush >= FLUSH_EVERY_MS) { flushAll(); lastFlush = Date.now(); }
  }
  flushAll();
  log(`detail fetch done: ${detailFetched} games collected, ${detailFailed} failed/not-yet-final, skater_stats_rows=${skaterStatsRows.length}`);

  const bySeasonCounts = {};
  for (const g of gamesMap.values()) bySeasonCounts[g.season] = (bySeasonCounts[g.season] || 0) + 1;
  mergeStatus({
    last_run_utc: new Date().toISOString(),
    mode,
    games_total: gamesMap.size,
    games_by_season: bySeasonCounts,
    team_stats_rows: teamStatsRows.length,
    goalie_stats_rows: goalieStatsRows.length,
    skater_stats_rows: skaterStatsRows.length,
  });
}

// ---------- kalshi/props phase: kalshi-markets.csv + props/*.csv.gz only ----
// Writes only KALSHI_CSV and files under PROPS_DIR -- never touches
// GAMES_CSV/TEAM_STATS_CSV/GOALIE_STATS_CSV/SKATER_STATS_CSV/shots, so it's
// safe to run (under KALSHI_LOCK_FILE) concurrently with a stats phase
// (under STATS_LOCK_FILE) running in another process. Reloads games/skater/
// goalie stats fresh from disk since a concurrent or prior stats phase may
// have updated them since this process started.
async function runKalshiPhase(mode) {
  fs.mkdirSync(PROPS_DIR, { recursive: true });
  const gamesMap = new Map();
  for (const row of loadCsvAsObjects(GAMES_CSV)) gamesMap.set(row.game_id, row);
  const skaterStatsRows = loadCsvAsObjects(SKATER_STATS_CSV);
  const goalieStatsRows = loadCsvAsObjects(GOALIE_STATS_CSV);

  const cutoffTs = await fetchHistoricalCutoffTs();
  log(`kalshi: historical cutoff (market_settled_ts) = ${cutoffTs ? new Date(cutoffTs * 1000).toISOString() : 'unknown'}`);

  // ----- Kalshi side -----
  const kalshiRows = loadCsvAsObjects(KALSHI_CSV);
  const kalshiByTicker = new Map(kalshiRows.map((r) => [r.ticker, r]));
  const gameIndex = buildGameIndex(gamesMap);

  let newSettled = 0;
  let newlyMatched = 0;
  const series3 = ['KXNHLGAME', 'KXNHLSPREAD', 'KXNHLTOTAL'];
  for (const series of series3) {
    const markets = await fetchAllSettledMarkets(series);
    for (const m of markets) {
      let row = kalshiByTicker.get(m.ticker);
      if (!row) {
        row = { series, ticker: m.ticker, event_ticker: m.event_ticker, game_id: '', yes_label: m.yes_sub_title || m.subtitle || '', result: m.result || '', close_time: m.close_time || '', settled_at: m.settlement_ts || '', last_candle_ts: '', last_candle_yes_bid: '', last_candle_yes_ask: '' };
        kalshiRows.push(row);
        kalshiByTicker.set(m.ticker, row);
        newSettled++;
      } else {
        row.result = m.result || row.result;
        row.settled_at = m.settlement_ts || row.settled_at;
      }
      if (!row.game_id) {
        const gid = matchEventToGame(series, m.event_ticker, gameIndex);
        if (gid) {
          row.game_id = gid;
          newlyMatched++;
          const game = gamesMap.get(gid);
          const candle = await lastCandleBeforePuckDrop(series, m.ticker, game.start_utc, cutoffTs);
          row.last_candle_ts = candle.ts || '';
          row.last_candle_yes_bid = candle.yes_bid ?? '';
          row.last_candle_yes_ask = candle.yes_ask ?? '';
        }
      }
    }
    log(`kalshi ${series}: ${markets.length} settled markets seen`);
  }
  writeCsv(KALSHI_CSV, KALSHI_COLUMNS, kalshiRows);
  log(`kalshi: ${newSettled} newly recorded, ${newlyMatched} newly matched to a game id`);
  await gitPublish();

  // ----- Kalshi props/team-totals: matched to game + (for player props) player -----
  fs.mkdirSync(PROPS_DIR, { recursive: true });
  const propsUnmatchedRows = loadCsvAsObjects(PROPS_UNMATCHED_CSV);
  const propsUnmatchedByTicker = new Map(propsUnmatchedRows.map((r) => [r.ticker, r]));
  const propsBySeasonLoaded = new Map(); // season -> { rows, dirty }
  for (const f of fs.readdirSync(PROPS_DIR)) {
    if (!f.endsWith('.csv.gz')) continue;
    propsBySeasonLoaded.set(f.replace(/\.csv\.gz$/, ''), { rows: loadCsvGz(path.join(PROPS_DIR, f)), dirty: false });
  }
  function propsSeasonEntry(season) {
    if (!propsBySeasonLoaded.has(season)) propsBySeasonLoaded.set(season, { rows: [], dirty: false });
    return propsBySeasonLoaded.get(season);
  }
  const propsRowByTicker = new Map();
  for (const entry of propsBySeasonLoaded.values()) for (const r of entry.rows) propsRowByTicker.set(r.ticker, r);

  const skaterNameIndex = buildNameIndex(skaterStatsRows);
  const goalieNameIndex = buildNameIndex(goalieStatsRows);

  // Fetch every series' market list up front (cheap -- a handful of paged
  // requests each) so total count is known before the slow part (matching +
  // per-market candle fetch) starts, which lets progress/ETA logging below
  // be accurate from the first log line instead of only within one series.
  const propsMarketsBySeries = new Map();
  let totalPropsMarkets = 0;
  for (const series of PROP_SERIES) {
    const markets = await fetchAllSettledMarkets(series);
    propsMarketsBySeries.set(series, markets);
    totalPropsMarkets += markets.length;
  }
  log(`props: ${totalPropsMarkets} settled markets to process across ${PROP_SERIES.length} series`);

  function flushPropsAll() {
    for (const [season, entry] of propsBySeasonLoaded) {
      if (entry.dirty) { writeCsvGz(path.join(PROPS_DIR, `${season}.csv.gz`), PROPS_COLUMNS, entry.rows); entry.dirty = false; }
    }
    writeCsv(PROPS_UNMATCHED_CSV, PROPS_COLUMNS, propsUnmatchedRows);
  }

  let propsNewSettled = 0;
  let propsNewlyMatched = 0;

  async function handlePropMarket(series, m) {
    const existing = propsRowByTicker.get(m.ticker);
    if (existing) {
      existing.result = m.result || existing.result;
      existing.settled_at = m.settlement_ts || existing.settled_at;
      return;
    }
    const pending = propsUnmatchedByTicker.get(m.ticker);
    const match = matchPropMarket(series, m.event_ticker, m.ticker, gameIndex, skaterNameIndex, goalieNameIndex);
    if (!match) {
      if (pending) {
        pending.result = m.result || pending.result;
        pending.settled_at = m.settlement_ts || pending.settled_at;
      } else {
        propsUnmatchedRows.push({
          series, ticker: m.ticker, event_ticker: m.event_ticker, game_id: '', team_abbr: '', player_id: '', player_name: '',
          yes_label: m.yes_sub_title || m.subtitle || '', result: m.result || '', close_time: m.close_time || '',
          settled_at: m.settlement_ts || '', last_candle_ts: '', last_candle_yes_bid: '', last_candle_yes_ask: '',
        });
        propsUnmatchedByTicker.set(m.ticker, propsUnmatchedRows[propsUnmatchedRows.length - 1]);
        propsNewSettled++;
      }
      return;
    }
    const game = gamesMap.get(match.game_id);
    const candle = await lastCandleBeforePuckDrop(series, m.ticker, game.start_utc, cutoffTs);
    const row = {
      series, ticker: m.ticker, event_ticker: m.event_ticker, game_id: match.game_id,
      team_abbr: match.team_abbr, player_id: match.player_id, player_name: match.player_name,
      yes_label: m.yes_sub_title || m.subtitle || '', result: m.result || '', close_time: m.close_time || '',
      settled_at: m.settlement_ts || '', last_candle_ts: candle.ts || '',
      last_candle_yes_bid: candle.yes_bid ?? '', last_candle_yes_ask: candle.yes_ask ?? '',
    };
    const seasonEntry = propsSeasonEntry(game.season);
    seasonEntry.rows.push(row);
    seasonEntry.dirty = true;
    propsRowByTicker.set(m.ticker, row);
    if (pending) {
      const idx = propsUnmatchedRows.indexOf(pending);
      if (idx >= 0) propsUnmatchedRows.splice(idx, 1);
      propsUnmatchedByTicker.delete(m.ticker);
    } else {
      propsNewSettled++;
    }
    propsNewlyMatched++;
  }

  let propsProcessed = 0;
  const propsStartTime = Date.now();
  let propsLastFlush = Date.now();
  const PROPS_FLUSH_EVERY_MS = 120000;
  for (const series of PROP_SERIES) {
    const markets = propsMarketsBySeries.get(series);
    const seriesTotal = markets.length;
    let seriesProcessed = 0;
    const seriesStartTime = Date.now();
    for (const m of markets) {
      await handlePropMarket(series, m);

      propsProcessed++;
      seriesProcessed++;
      if (seriesProcessed % 500 === 0 || seriesProcessed === seriesTotal) {
        const globalElapsedMs = Date.now() - propsStartTime;
        const globalRate = propsProcessed / globalElapsedMs; // markets per ms, across all series
        const globalEtaMin = globalRate > 0 ? ((totalPropsMarkets - propsProcessed) / globalRate / 60000) : 0;
        const seriesElapsedMs = Date.now() - seriesStartTime;
        const seriesRate = seriesProcessed / seriesElapsedMs; // markets per ms, this series only
        const seriesEtaMin = seriesRate > 0 ? ((seriesTotal - seriesProcessed) / seriesRate / 60000) : 0;
        log(`props progress: series=${series} ${seriesProcessed}/${seriesTotal} (${(seriesProcessed / seriesTotal * 100).toFixed(1)}%) seriesETA=${seriesEtaMin.toFixed(1)}m | overall ${propsProcessed}/${totalPropsMarkets} (${(propsProcessed / totalPropsMarkets * 100).toFixed(1)}%) elapsed=${(globalElapsedMs / 60000).toFixed(1)}m overallETA=${globalEtaMin.toFixed(1)}m`);
      }
      if (Date.now() - propsLastFlush >= PROPS_FLUSH_EVERY_MS) { flushPropsAll(); propsLastFlush = Date.now(); log('props flush: wrote progress to disk'); }
    }
    log(`kalshi ${series}: ${markets.length} settled markets seen`);
    flushPropsAll();
    await gitPublish();
  }
  log(`kalshi props: ${propsNewSettled} newly recorded, ${propsNewlyMatched} newly matched to game+player, ${propsUnmatchedRows.length} pending unmatched`);

  // ----- status.json -----
  const unmatched = kalshiRows.filter((r) => !r.game_id);
  const matchedClose = kalshiRows.filter((r) => r.game_id).map((r) => r.close_time).sort();
  const propsBySeasonCounts = {};
  for (const [season, entry] of propsBySeasonLoaded) propsBySeasonCounts[season] = entry.rows.length;
  const propsRowsTotal = [...propsBySeasonLoaded.values()].reduce((n, e) => n + e.rows.length, 0);
  mergeStatus({
    last_run_utc: new Date().toISOString(),
    mode,
    kalshi_markets_total: kalshiRows.length,
    kalshi_markets_unmatched: unmatched.length,
    kalshi_earliest_close_time: matchedClose[0] || null,
    props_rows_total: propsRowsTotal,
    props_by_season: propsBySeasonCounts,
    props_unmatched: propsUnmatchedRows.length,
  });

  log(`done: kalshi_markets=${kalshiRows.length} unmatched=${unmatched.length} props=${propsRowsTotal} props_unmatched=${propsUnmatchedRows.length}`);
}

process.on('SIGINT', () => { log('SIGINT: exiting (progress already flushed periodically; rerun to resume)'); process.exit(130); });
process.on('SIGTERM', () => { log('SIGTERM: exiting (progress already flushed periodically; rerun to resume)'); process.exit(143); });

(async () => {
  const mode = process.argv.includes('--backfill') ? 'backfill' : 'default';
  const forced = process.argv.includes('--force');
  const statsOnly = process.argv.includes('--stats-only');
  if (mode === 'default' && !forced && !isScheduledRunTime()) {
    log(`not the scheduled run time (${etHhMm(new Date())} ET, target ${SCHEDULED_ET_TIME}), no-op exit`);
    return;
  }

  // Stats phase: always runs (own lock, own files) -- this is what keeps the
  // daily 8am refresh working even while a slow kalshi/props backfill is
  // still holding KALSHI_LOCK_FILE in another process.
  if (!acquireLock(STATS_LOCK_FILE)) {
    log('stats: another stats run is in progress, exiting');
    return;
  }
  try {
    await runStatsPhase(mode);
    await gitPublish();
  } finally {
    releaseLock(STATS_LOCK_FILE);
  }

  if (statsOnly) { log('--stats-only: skipping kalshi/props phase'); return; }

  // Kalshi/props phase: own lock, own files. If another process (e.g. a
  // long-running --backfill) already holds it, skip rather than block --
  // the stats phase above already ran either way.
  if (!acquireLock(KALSHI_LOCK_FILE)) {
    log('kalshi: another kalshi/props run is in progress, skipping kalshi/props phase this run');
    return;
  }
  try {
    await runKalshiPhase(mode);
    await gitPublish();
  } finally {
    releaseLock(KALSHI_LOCK_FILE);
  }
})().catch((e) => {
  console.error('fatal:', e);
  process.exitCode = 1;
});
