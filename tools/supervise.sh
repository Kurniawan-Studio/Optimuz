#!/usr/bin/env bash
# Keeps keep-alive.sh and tunnel.sh themselves alive.
#
#   ./tools/supervise.sh          # start (idempotent), detached
#   ./tools/supervise.sh status   # what is running and how fresh
#   ./tools/supervise.sh stop     # stop the supervisor and its children
#
# The two daemons watch the server and the tunnel, but nothing watches them.
# Under heavy load one of them has been observed to wedge: the loop stops
# making progress while the process stays alive, so a plain "is the pid there"
# check would pass forever. Each daemon refreshes a heartbeat file every
# iteration; this supervisor restarts any daemon whose heartbeat goes stale.
#
# Everything in the hot loop is a bash BUILTIN (read, kill, printf, [[ ]])
# rather than a subprocess. This host runs inside proot, and under load its
# syscall emulation returns ENOSYS for fork/pipe: a supervisor built out of
# `cat`, `date` and `stat` was dying with "fork: Function not implemented"
# exactly when it was needed most. Fewer forks is the whole point here.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="${OPTIMUS_LOG_DIR:-$ROOT/logs}"
SUPERVISOR_LOG="$LOG_DIR/supervise.log"
CHECK_INTERVAL="${OPTIMUS_SUPERVISE_INTERVAL:-20}"
STALE_AFTER="${OPTIMUS_SUPERVISE_STALE:-90}"
PID_FILE="/tmp/optimus-supervisor.pid"

# Orphans (PPID 1) older than this are reaped, so a test that is legitimately
# running its browser is never disturbed.
CHROME_ORPHAN_MIN_AGE=120
CHROME_PATTERN='puppeteer_dev_chrome_pro[f]ile-'

mkdir -p "$LOG_DIR"

# All-builtin clock: `date` would fork, and fork is what breaks here.
now() { printf '%(%s)T' -1; }

log() { printf '%s %s\n' "$(printf '%(%Y-%m-%dT%H:%M:%S%z)T' -1)" "$*" >>"$SUPERVISOR_LOG" 2>/dev/null || true; }

read_file() {
  local value=''
  [ -f "$1" ] || return 1
  IFS= read -r value <"$1" || [ -n "$value" ] || return 1
  printf '%s' "$value"
}

supervisor_alive() {
  local pid
  pid="$(read_file "$PID_FILE")" || return 1
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

# A daemon counts as wedged when its heartbeat is older than STALE_AFTER.
# The heartbeat file holds a unix timestamp, so this is pure arithmetic —
# no `stat`, no fork.
heartbeat_fresh() {
  local stamp
  stamp="$(read_file "$1")" || return 1
  [[ "$stamp" =~ ^[0-9]+$ ]] || return 1
  [ $(( $(now) - stamp )) -lt "$STALE_AFTER" ]
}

start_service() {
  setsid nohup "$ROOT/$1" >/dev/null 2>&1 </dev/null &
  sleep 1
}

# Reap headless Chrome that lost its owner. Chrome spawned by a running test
# has a live parent, so PPID 1 means the runner is gone and only the zygotes
# remain, each spinning near 90% CPU.
reap_orphan_chrome() {
  local pids pid ppid age
  pids="$(pgrep -f "$CHROME_PATTERN" 2>/dev/null)" || return 0
  [ -n "$pids" ] || return 0
  for pid in $pids; do
    read -r ppid age < <(ps -o ppid=,etimes= -p "$pid" 2>/dev/null) || continue
    [ "${ppid:-}" = "1" ] || continue
    [ "${age:-0}" -ge "$CHROME_ORPHAN_MIN_AGE" ] || continue
    kill -9 "$pid" 2>/dev/null && log "chrome yatim pid $pid (${age}s) dihentikan"
  done
  return 0
}

check_service() {
  local name="$1" pidfile="$2" script="$3" beat="$4" pid
  pid="$(read_file "$pidfile")" || pid=''

  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
    log "$name mati; memulai ulang"
    start_service "$script"
    return 0
  fi

  if ! heartbeat_fresh "$beat"; then
    log "$name macet (heartbeat basi); dipaksa ulang"
    kill -9 "$pid" 2>/dev/null
    rm -f "$pidfile"
    sleep 1
    start_service "$script"
  fi
  return 0
}

case "${1:-start}" in
  status)
    if supervisor_alive; then echo "supervisor aktif (pid $(read_file "$PID_FILE"))"
    else echo "supervisor TIDAK berjalan"; fi
    check() {
      local name="$1" pidfile="$2" beat="$3" pid
      pid="$(read_file "$pidfile")" || pid=''
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        if heartbeat_fresh "$beat"; then echo "$name: berjalan (pid $pid) — sehat"
        else echo "$name: berjalan (pid $pid) — MACET"; fi
      else
        echo "$name: MATI"
      fi
    }
    check keep-alive /tmp/optimus-watchdog.pid "$LOG_DIR/keep-alive.beat"
    check tunnel /tmp/optimus-tunnel.pid "$LOG_DIR/tunnel.beat"
    echo "chrome yatim: $(pgrep -cf "$CHROME_PATTERN" 2>/dev/null || echo 0)"
    exit 0
    ;;

  stop)
    if supervisor_alive; then
      kill "$(read_file "$PID_FILE")" 2>/dev/null
      rm -f "$PID_FILE"
      echo "supervisor dihentikan"
    else
      echo "supervisor memang tidak berjalan"
    fi
    exit 0
    ;;

  run)
    echo $$ >"$PID_FILE"
    trap 'rm -f "$PID_FILE"' EXIT INT TERM
    log "supervisor mulai (pid $$)"
    while true; do
      # Each call is guarded: a transient ENOSYS must skip a cycle, not kill
      # the supervisor — it is the last line of defence.
      reap_orphan_chrome || true
      check_service keep-alive /tmp/optimus-watchdog.pid tools/keep-alive.sh "$LOG_DIR/keep-alive.beat" || true
      check_service tunnel /tmp/optimus-tunnel.pid tools/tunnel.sh "$LOG_DIR/tunnel.beat" || true
      sleep "$CHECK_INTERVAL"
    done
    ;;

  start)
    if supervisor_alive; then
      echo "supervisor sudah berjalan (pid $(read_file "$PID_FILE"))"
      exit 0
    fi
    # stdout+stderr go to the log: a silent death is undebuggable, and this
    # loop has been observed to disappear without a trace once already.
    setsid nohup "$0" run >>"$SUPERVISOR_LOG" 2>&1 </dev/null &
    sleep 1
    if supervisor_alive; then
      echo "supervisor aktif (pid $(read_file "$PID_FILE"))"
      echo "log: $SUPERVISOR_LOG"
    else
      echo "supervisor gagal dimulai; periksa $SUPERVISOR_LOG" >&2
      exit 1
    fi
    ;;

  *)
    echo "Pemakaian: $0 [start|run|status|stop]" >&2
    exit 2
    ;;
esac
