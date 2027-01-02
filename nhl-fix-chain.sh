#!/usr/bin/env bash
# One-off orchestrator for the nhl-collector candle-price bug fix + resumed
# backfill. Runs fully detached (survives SSH/session disconnects) so a
# repeat of the Dec 27 kill-on-logout incident can't happen again.
#
# Steps, strictly sequential, never two at once:
#   1. Price retry for KXNHLGAME only, then push.
#   2. Price retry for KXNHLSPREAD + KXNHLTOTAL, then push.
#   3. Full backfill run (now includes periodic props flush/progress), then push.
#
# Lock discipline: holds the same .nhl-collector-kalshi.lock file
# nhl-collector.js's own kalshi/props phase uses (same protocol: plain-text
# PID) for steps 1-2, since the retry script writes the same kalshi-markets
# .csv/props .csv.gz files that phase writes and the two must never run
# concurrently. Deliberately does NOT touch .nhl-collector.lock (the stats
# lock) at all, so the 8am daily run can still refresh games/team/goalie/
# skater/shots the whole time this chain is running. Releases the kalshi
# lock immediately before step 3 so nhl-collector.js's own kalshi-phase
# acquireLock()/releaseLock() takes over cleanly; PM2's 8am ET cron_restart,
# which calls that same acquireLock() on the same file, will see it held and
# skip just its kalshi/props phase (its stats phase still runs normally) for
# as long as *any* part of this chain -- including step 3 -- is running.
set -u
cd /home/trader/kalshi-feed || exit 1

LOG=/home/trader/kalshi-feed/.nhl-fix-chain.log
LOCK=/home/trader/kalshi-feed/.nhl-collector-kalshi.lock

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ) $*" >> "$LOG"; }

fail() {
  log "FAILED: $*"
  log "chain aborted, lock released"
  rm -f "$LOCK"
  exit 1
}

# ---- acquire lock (clean up stale lock from a dead PID first) ----
if [ -f "$LOCK" ]; then
  old_pid=$(cat "$LOCK" 2>/dev/null)
  if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
    fail "lock held by live PID $old_pid, refusing to start"
  fi
  log "removing stale lock (dead PID $old_pid)"
  rm -f "$LOCK"
fi
echo $$ > "$LOCK"
log "chain started, lock held by PID $$"

# ---- step 1: KXNHLGAME price retry + push ----
log "step 1: price retry for KXNHLGAME"
node retry-nhl-candle-prices.js KXNHLGAME >> "$LOG" 2>&1 || fail "step 1 retry script"
git add data/nhl >> "$LOG" 2>&1
if ! git diff --cached --quiet -- data/nhl; then
  git commit -m "nhl: backfill candle prices for KXNHLGAME (historical-endpoint parse fix)" --quiet >> "$LOG" 2>&1 || fail "step 1 commit"
  git push origin main --quiet >> "$LOG" 2>&1 || fail "step 1 push"
  log "step 1: pushed"
else
  log "step 1: nothing to commit"
fi

# ---- step 2: KXNHLSPREAD + KXNHLTOTAL price retry + push ----
log "step 2: price retry for KXNHLSPREAD, KXNHLTOTAL"
node retry-nhl-candle-prices.js KXNHLSPREAD KXNHLTOTAL >> "$LOG" 2>&1 || fail "step 2 retry script"
git add data/nhl >> "$LOG" 2>&1
if ! git diff --cached --quiet -- data/nhl; then
  git commit -m "nhl: backfill candle prices for KXNHLSPREAD/KXNHLTOTAL (historical-endpoint parse fix)" --quiet >> "$LOG" 2>&1 || fail "step 2 commit"
  git push origin main --quiet >> "$LOG" 2>&1 || fail "step 2 push"
  log "step 2: pushed"
else
  log "step 2: nothing to commit"
fi

# ---- step 3: full backfill (props phase now flushes every 2min + logs
# progress/ETA every 500 markets), then push. Release our lock first so
# nhl-collector.js's own acquireLock()/releaseLock() takes over cleanly. ----
log "step 3: releasing orchestrator lock, handing off to nhl-collector.js's own lock"
rm -f "$LOCK"
log "step 3: starting full backfill (props phase)"
node nhl-collector.js --backfill --force >> "$LOG" 2>&1
code=$?
if [ $code -ne 0 ]; then
  log "FAILED: step 3 backfill exited with code $code"
  exit 1
fi
log "step 3: backfill finished"
git add data/nhl >> "$LOG" 2>&1
if ! git diff --cached --quiet -- data/nhl; then
  git commit -m "nhl: full props backfill with resumable flush/progress logging" --quiet >> "$LOG" 2>&1 || { log "FAILED: step 3 commit"; exit 1; }
  git push origin main --quiet >> "$LOG" 2>&1 || { log "FAILED: step 3 push"; exit 1; }
  log "step 3: pushed"
else
  log "step 3: nothing to commit (nhl-collector.js's own gitPublish may have already pushed)"
fi

log "chain complete"
