#!/usr/bin/env bash
# Stops all processes of the user pr-agent, then copies its result files to result/.
# Usage: bash stop-agent.sh <file name pattern>...
# Run it before any step that uses an action: actions and their post steps get ACTIONS_RUNTIME_TOKEN.
set -e
id pr-agent >/dev/null 2>&1 || exit 0
sudo usermod --lock --expiredate 1 pr-agent # cron and at start nothing more for it
for _ in 1 2 3 4 5 6 7 8 9 10; do
  ps -o pid=,args= -u pr-agent || break
  sudo pkill -KILL -u pr-agent || true
  sleep 1
done
if pgrep -u pr-agent; then echo "::error::A process of pr-agent is still running"; exit 1; fi
# Only regular files leave: a link could point to a file of the runner.
for name in "$@"; do
  sudo find /home/pr-agent/result -maxdepth 1 -type f -name "$name" -exec cp {} result/ \;
done
sudo chown -R runner: result
