#!/bin/sh
# Sample pi-tick --on-complete hook: push to ntfy when a potok job did not succeed.
#   pi-tick add ... --prompt "exec potok run .potok/x.yaml" --on-complete "NTFY_TOPIC=my-topic /path/to/notify-ntfy.sh"
# pi-tick passes the run record as JSON on stdin; potok's summary line is its last output line.
# Needs jq and curl. NTFY_URL defaults to https://ntfy.sh; a topic there is public, so pick an unguessable one.
set -eu
rec=$(cat)
printf '%s' "$rec" | jq -e '.exitCode == 0 or .reason == "skipped"' > /dev/null && exit 0
job=$(printf '%s' "$rec" | jq -r .jobId)
printf '%s' "$rec" | jq -r '"\(.reason // "failed"): \(.error // .finalTextPreview // "no summary")\npi-tick show \(.jobId) --run-id \(.runId)"' |
  curl -fsS -H "Title: pi-tick $job failed" -H "Priority: high" --data-binary @- "${NTFY_URL:-https://ntfy.sh}/${NTFY_TOPIC:?set NTFY_TOPIC}" > /dev/null
