#!/usr/bin/env bash
# Keeps the OPTIMUS server running without systemd, cron or supervisord.
#
#   ./tools/keep-alive.sh          # start the watchdog (idempotent)
#   ./tools/keep-alive.sh status   # watchdog + server health
#   ./tools/keep-alive.sh stop     # stop watchdog and server
#   ./tools/keep-alive.sh run      # internal: the daemon loop itself
#
# The watchdog polls /api/health and restarts the server whenever it stops
# answering, so a crash or an OOM kill never leaves the app stuck on
# "Server OPTIMUS tidak dapat dihubungi".
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8080}"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
INTERVAL="${OPTIMUS_WATCH_INTERVAL:-5}"
STARTUP_GRACE="${OPTIMUS_STARTUP_GRACE:-20}"

PID_FILE="${OPTIMUS_WATCH_PID:-/tmp/optimus-watchdog.pid}"
LOG_DIR="${OPTIMUS_LOG_DIR:-$ROOT/logs}"
SERVER_LOG="$LOG_DIR/server.log"
WATCH_LOG="$LOG_DIR/watchdog.log"
BEAT_FILE="$LOG_DIR/keep-alive.beat"
mkdir -p "$LOG_DIR"

# A heartbeat the supervisor reads: if this file stops being refreshed, this
# loop has wedged (it has happened once, under heavy load) and must be
# restarted from outside rather than trusted to recover on its own.
# printf with %()T is a bash builtin — `date` would fork, and this host's
# proot syscall emulation starts returning ENOSYS for fork under load.
beat() { printf '%(%s)T' -1 >"$BEAT_FILE" 2>/dev/null || true; }

# Polls the health endpoint. A watchdog must never die on curl itself.
health_ok() {
  curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1
}

# True when *something* answers on the port (healthy or not).
port_in_use() {
  curl -fsS -m 2 -o /dev/null "http://127.0.0.1:${PORT}/" 2>/dev/null
}

log() {
  printf '%s %s\n' "$(printf '%(%Y-%m-%dT%H:%M:%S%z)T' -1)" "$*" >>"$WATCH_LOG"
}

server_binary() {
  if [ -x "$ROOT/target/release/optimus-server" ]; then
    echo "$ROOT/target/release/optimus-server"
  elif [ -x "$ROOT/target/debug/optimus-server" ]; then
    echo "$ROOT/target/debug/optimus-server"
  fi
}

watcher_alive() {
  [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null
}

# ---------------------------------------------------------------------------
# Internal daemon loop
# ---------------------------------------------------------------------------
if [ "${1:-start}" = "run" ]; then
  echo $$ >"$PID_FILE"
  trap 'rm -f "$PID_FILE"' EXIT INT TERM

  BIN="$(server_binary)"
  if [ -z "$BIN" ]; then
    log "binary optimus-server tidak ada; watchdog berhenti"
    exit 1
  fi

  log "watchdog mulai (pid $$), port $PORT, binary $BIN"
  fails=0

  while true; do
    beat
    if health_ok; then
      fails=0
      sleep "$INTERVAL"
      continue
    fi

    if port_in_use; then
      # The port answers but /api/health does not: a foreign process owns it.
      # Restarting here would fight it, so just wait and observe.
      log "port $PORT terpakai proses lain; menunggu"
      sleep 10
      continue
    fi

    fails=$((fails + 1))
    log "server tidak menjawah (percobaan $fails); memulai ulang"
    pkill -f '[o]ptimus-server' 2>/dev/null
    sleep 1

    OPTIMUS_ROOT="$ROOT" \
    OPTIMUS_DATA_DIR="$ROOT/data" \
    PORT="$PORT" \
    OPTIMUS_STORE="${OPTIMUS_STORE:-file}" \
      nohup "$BIN" >>"$SERVER_LOG" 2>&1 &

    for _ in $(seq 1 "$STARTUP_GRACE"); do
      health_ok && break
      sleep 1
    done

    if health_ok; then
      log "server pulih di $HEALTH_URL"
      fails=0
    else
      log "server masih tidak sehat setelah $STARTUP_GRACE detik"
      # Back off instead of hot-looping when the binary keeps failing.
      sleep $((fails < 10 ? fails * 5 : 30))
    fi
  done
fi

# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------
case "${1:-start}" in
  status)
    if watcher_alive; then
      echo "watchdog aktif (pid $(cat "$PID_FILE"))"
    else
      echo "watchdog TIDAK berjalan"
    fi
    if health_ok; then
      echo "server sehat — $HEALTH_URL"
    else
      echo "server TIDAK sehat — $HEALTH_URL"
    fi
    exit 0
    ;;

  stop)
    if watcher_alive; then
      kill "$(cat "$PID_FILE")" 2>/dev/null
      rm -f "$PID_FILE"
      echo "watchdog dihentikan"
    else
      echo "watchdog memang tidak berjalan"
    fi
    pkill -f '[o]ptimus-server' 2>/dev/null
    echo "server dihentikan"
    exit 0
    ;;

  start)
    if watcher_alive; then
      echo "watchdog sudah berjalan (pid $(cat "$PID_FILE"))"
      health_ok && echo "server sehat — $HEALTH_URL"
      exit 0
    fi
    if [ -z "$(server_binary)" ]; then
      echo "Binary optimus-server belum ada." >&2
      echo "Jalankan: cargo build --release -p optimus-server" >&2
      exit 1
    fi
    # Re-exec this same script as a detached daemon in its own session, so
    # closing the terminal or ending the agent shell cannot take it down.
    setsid nohup "$0" run </dev/null >/dev/null 2>&1 &
    sleep 1
    if watcher_alive; then
      echo "watchdog aktif (pid $(cat "$PID_FILE"))"
      echo "log: $WATCH_LOG"
    else
      echo "watchdog gagal dimulai; periksa $WATCH_LOG" >&2
      exit 1
    fi
    ;;

  *)
    echo "Pemakaian: $0 [start|run|status|stop]" >&2
    exit 2
    ;;
esac
