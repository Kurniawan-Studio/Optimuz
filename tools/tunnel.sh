#!/usr/bin/env bash
# Public HTTPS tunnel for the OPTIMUS server, without any account.
#
#   ./tools/tunnel.sh          # start (idempotent), prints the current URL
#   ./tools/tunnel.sh status   # current URL + is it alive?
#   ./tools/tunnel.sh stop     # stop the tunnel
#   ./tools/tunnel.sh run      # internal: the daemon loop itself
#
# cloudflared quick tunnels hand out a fresh *.trycloudflare.com hostname on
# every restart, so the daemon keeps the latest URL in logs/tunnel-url.txt.
# The watchdog restarts the tunnel whenever it dies or the URL goes stale.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="${OPTIMUS_LOG_DIR:-$ROOT/logs}"
TUNNEL_LOG="$LOG_DIR/tunnel.log"
URL_FILE="$LOG_DIR/tunnel-url.txt"
PID_FILE="/tmp/optimus-tunnel.pid"
BEAT_FILE="$LOG_DIR/tunnel.beat"
LOCAL_URL="http://127.0.0.1:${PORT:-8080}"
INTERVAL="${OPTIMUS_TUNNEL_INTERVAL:-5}"

mkdir -p "$LOG_DIR"

# Heartbeat for the supervisor: a wedged loop stops refreshing this file.
# printf %()T is a builtin; `date` would fork and fork is what breaks here.
beat() { printf '%(%s)T' -1 >"$BEAT_FILE" 2>/dev/null || true; }

# Locate the cloudflared binary: PATH, project, then /usr/local/bin.
find_binary() {
  if command -v cloudflared >/dev/null 2>&1; then
    command -v cloudflared
  elif [ -x "$ROOT/tools/cloudflared" ]; then
    echo "$ROOT/tools/cloudflared"
  elif [ -x /usr/local/bin/cloudflared ]; then
    echo /usr/local/bin/cloudflared
  fi
}

tunnel_alive() {
  [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null
}

# The daemon's own PID says nothing about the tunnel: it survives while
# cloudflared underneath it can be dead. Check the real process.
cloudflared_running() {
  pgrep -f 'cloudflared.*tunnel' >/dev/null 2>&1
}

# Healthy means: daemon up, cloudflared up, and a hostname we can hand out.
tunnel_healthy() {
  tunnel_alive && cloudflared_running && url_fresh
}

current_url() {
  [ -f "$URL_FILE" ] && cat "$URL_FILE" 2>/dev/null
}

# The URL is only useful if it is recent; a stale one means the tunnel died.
url_fresh() {
  local url file
  url="$(current_url)"
  [ -n "$url" ] || return 1
  [ -f "$URL_FILE" ] || return 1
  file="$URL_FILE"
  # Newer than 10 minutes.
  [ -n "$(find "$file" -mmin -10 2>/dev/null)" ]
}

case "${1:-start}" in
  status)
    if tunnel_alive; then echo "daemon tunnel aktif (pid $(cat "$PID_FILE"))"; else echo "daemon tunnel TIDAK berjalan"; fi
    if cloudflared_running; then echo "cloudflared berjalan"; else echo "cloudflared MATI"; fi
    url="$(current_url)"
    if [ -n "$url" ]; then
      echo "url: $url"
      if curl -fsS -m 8 "$url/api/health" >/dev/null 2>&1; then
        echo "url TERUJI menjawab dari internet"
      else
        echo "url TIDAK menjawab"
      fi
    else
      echo "url: belum ada"
    fi
    exit 0
    ;;

  stop)
    if tunnel_alive; then kill "$(cat "$PID_FILE")" 2>/dev/null; rm -f "$PID_FILE"; echo "tunnel dihentikan"; fi
    pkill -f '[c]loudflared tunnel' 2>/dev/null
    exit 0
    ;;

  run)
    BIN="$(find_binary)"
    if [ -z "$BIN" ]; then
      echo "cloudflared tidak ditemukan" >>"$TUNNEL_LOG"
      exit 1
    fi
    echo $$ >"$PID_FILE"
    trap 'rm -f "$PID_FILE"' EXIT INT TERM
    echo "$(printf '%(%F %T)T' -1) tunnel daemon mulai (pid $$)" >>"$TUNNEL_LOG"

    while true; do
      beat
      # End-to-end check: the only proof a public URL works is that it answers.
      url="$(current_url)"
      if tunnel_alive && cloudflared_running && [ -n "$url" ] \
        && curl -fsS -m 8 "$url/api/health" >/dev/null 2>&1; then
        sleep "$INTERVAL"
        continue
      fi

      echo "$(printf '%(%F %T)T' -1) tunnel tidak sehat; memulai ulang" >>"$TUNNEL_LOG"
      pkill -f '[c]loudflared tunnel' 2>/dev/null
      rm -f "$URL_FILE"
      sleep 1
      nohup "$BIN" tunnel --url "$LOCAL_URL" >>"$TUNNEL_LOG" 2>&1 &
      sleep 8
      # Pull the freshly minted hostname out of cloudflared's output.
      for _ in $(seq 1 20); do
        url="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | tail -1)"
        if [ -n "$url" ]; then
          printf '%s\n' "$url" >"$URL_FILE"
          echo "$(printf '%(%F %T)T' -1) url baru: $url" >>"$TUNNEL_LOG"
          break
        fi
        sleep 1
      done
      # Wait until the new URL actually answers before declaring success.
      for _ in $(seq 1 20); do
        url="$(current_url)"
        if [ -n "$url" ] && curl -fsS -m 8 "$url/api/health" >/dev/null 2>&1; then
          echo "$(printf '%(%F %T)T' -1) url aktif: $url" >>"$TUNNEL_LOG"
          break
        fi
        sleep 2
      done
      sleep "$INTERVAL"
    done
    ;;

  start)
    BIN="$(find_binary)"
    if [ -z "$BIN" ]; then
      echo "cloudflared tidak ditemukan. Unduh dari:" >&2
      echo "  https://github.com/cloudflare/cloudflared/releases/latest" >&2
      exit 1
    fi
    if tunnel_alive; then
      echo "tunnel sudah berjalan (pid $(cat "$PID_FILE"))"
      url="$(current_url)"; [ -n "$url" ] && echo "url: $url"
      exit 0
    fi
    # Detach into its own session so closing the terminal cannot kill it.
    setsid nohup "$0" run </dev/null >/dev/null 2>&1 &
    # Wait until the URL is minted *and* answers from the internet.
    for _ in $(seq 1 45); do
      url="$(current_url)"
      if [ -n "$url" ] && curl -fsS -m 8 "$url/api/health" >/dev/null 2>&1; then
        echo "tunnel aktif"
        echo "url: $url"
        exit 0
      fi
      sleep 1
    done
    echo "tunnel belum memberi url yang aktif; periksa $TUNNEL_LOG" >&2
    exit 1
    ;;

  *)
    echo "Pemakaian: $0 [start|run|status|stop]" >&2
    exit 2
    ;;
esac
