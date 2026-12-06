#!/usr/bin/env bash
# Run a command while holding one of N "browser slots" (headless browsers are heavy: only N may run at once).
#   scripts/slot.sh timeout 600 node scripts/play.mjs …
N=${WD_SLOTS:-3}
while :; do
  for i in $(seq 1 "$N"); do
    exec {fd}>"/tmp/wd-browser-$i.lock"
    if flock -n "$fd"; then
      "$@"
      exit $?
    fi
    exec {fd}>&-
  done
  sleep 2
done
