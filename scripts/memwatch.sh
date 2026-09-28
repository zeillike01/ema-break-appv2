#!/bin/bash
# Memory watchdog — samples the 2 GiB cgroup cap so a crash leaves evidence.
#
#   bash scripts/memwatch.sh [interval_seconds]      # default 2s
#
# Writes to data/memwatch.tsv, which lives on the virtiofs mount and therefore
# SURVIVES a sandbox restart. That matters: every cgroup counter (current, peak,
# memory.events) resets when the container is recreated, so the only way to see
# state *at the moment of death* is a log that outlives the container.
#
# Reading the log afterwards:
#   · uptime_s DROPS  -> that row is the first sample of a new container: a
#                        restart happened between the previous row and this one.
#   · the row just BEFORE an uptime drop is the last recorded state before the
#                        container went away.
#   · currentMB near maxMB (~2048) on that row  -> memory pressure is the cause.
#   · oom_kill > 0, or `dmesg | grep -i 'killed process'` -> definitive.
#   · crash with currentMB well under 2048 and max_events flat -> memory is NOT
#                        the cause; look elsewhere (control plane, VM, network).
set -u

INT="${1:-2}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$ROOT/data/memwatch.tsv"
CG=/sys/fs/cgroup

mkdir -p "$ROOT/data"
if [ ! -f "$LOG" ]; then
  printf 'utc\tuptime_s\tcurrentMB\tpeakMB\tmaxMB\tmax_events\toom_kill\ttop_proc\ttop_rssMB\n' >> "$LOG"
fi

echo "memory watchdog -> $LOG  (every ${INT}s — Ctrl-C to stop)"
echo "cap = $(( $(cat $CG/memory.max) / 1048576 )) MB"

while :; do
  CUR=$((  $(cat $CG/memory.current) / 1048576 ))
  PEAK=$(( $(cat $CG/memory.peak)    / 1048576 ))
  MAX=$((  $(cat $CG/memory.max)     / 1048576 ))
  MEV=$(awk '/^max /{print $2}'      $CG/memory.events)
  OK=$(awk  '/^oom_kill /{print $2}' $CG/memory.events)
  TOP="$(ps -eo rss=,comm= --sort=-rss 2>/dev/null | head -1)"
  TOPN="$(echo "$TOP" | awk '{print $2}')"
  TOPR="$(echo "$TOP" | awk '{printf "%d", $1/1024}')"

  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$(date -u +%H:%M:%S)" "$(cut -d' ' -f1 /proc/uptime)" \
    "$CUR" "$PEAK" "$MAX" "${MEV:-?}" "${OK:-?}" "${TOPN:-?}" "${TOPR:-?}" \
    | tee -a "$LOG"

  sleep "$INT"
done
