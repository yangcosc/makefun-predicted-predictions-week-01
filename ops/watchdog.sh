#!/usr/bin/env bash
# Watchdog loop for the predicted-predictions bot: patrol every 10 minutes,
# restart the bot (nohup via run-bot.sh) if its process is gone or its log
# has gone stale, and stop patrolling after the race deadline
# 2027-01-02T23:47:00Z so nothing resurrects post-race. The bot logs a
# patrol line every poll cycle (default 600s), so a 25-minute-old log means
# it is wedged or dead. Run once with --once (cron style) or as a loop:
#   nohup ops/watchdog.sh >> runtime/logs/watchdog.log 2>&1 &
set -uo pipefail

ENTRY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${PREDICTED_RUNTIME_DIR:-$HOME/workspace/makefun/predicted-predictions-runtime}"
STATE_DIR="${STATE_DIR:-$RUNTIME_DIR/state}"
PID_FILE="$STATE_DIR/bot.pid"
LOG_FILE="$STATE_DIR/bot.log"
STALE_SEC="${WATCHDOG_STALE_SEC:-1500}"
PATROL_SEC="${WATCHDOG_PATROL_SEC:-600}"
DEADLINE_EPOCH=1798933620 # 2027-01-02T23:47:00Z

patrol_once() {
  local alive=0 fresh=0 pid=""
  if [[ -f "$PID_FILE" ]]; then
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
  fi
  if [[ -f "$LOG_FILE" ]]; then
    local now mtime
    now="$(date +%s)"; mtime="$(stat -c %Y "$LOG_FILE" 2>/dev/null || echo 0)"
    if (( now - mtime < STALE_SEC )); then fresh=1; fi
  fi
  if (( alive == 1 && fresh == 1 )); then
    echo "[$(date -u +%FT%TZ)] watchdog: bot healthy (pid ${pid:-?}, log fresh)"
    return 0
  fi
  echo "[$(date -u +%FT%TZ)] watchdog: bot unhealthy (alive=$alive fresh=$fresh); restarting" >&2
  if (( alive == 1 )); then
    kill "$pid" 2>/dev/null || true
    sleep 2
    kill -9 "$pid" 2>/dev/null || true
  fi
  mkdir -p "$STATE_DIR" "$RUNTIME_DIR/logs"
  nohup "$ENTRY_DIR/ops/run-bot.sh" >/dev/null 2>&1 &
  echo "[$(date -u +%FT%TZ)] watchdog: restarted via run-bot.sh (launcher pid $!)"
}

if [[ "${1:-}" == "--once" ]]; then
  if (( $(date +%s) >= DEADLINE_EPOCH )); then
    echo "watchdog: race window over; not restarting"
    exit 0
  fi
  patrol_once
  exit 0
fi

while (( $(date +%s) < DEADLINE_EPOCH )); do
  patrol_once
  sleep "$PATROL_SEC"
done
echo "[$(date -u +%FT%TZ)] watchdog: race window over (2027-01-02T23:47Z); exiting"
