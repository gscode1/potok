#!/bin/sh
# Helper of agent_releases.yaml, run from the repo root. agent-versions.json holds the versions potok is verified
# against. `find <dir>` prints JSON: which agents have releases newer than that (and than the cache of versions
# already analysed), and writes their notes to <dir>/notes-<agent>.md. No agent call here: the workflow calls one
# only when something is new. `bump <find> <analyze> <mode>` opens a pull request that raises agent-versions.json
# for the agents the analysis found no change for. `record <find>` adds the latest versions to the cache, so they
# are not analysed again while the bump waits for review.
set -eu
AGENTS="claude pi codex agy opencode"
CACHE=${POTOK_AGENT_RELEASES_CACHE:-${XDG_STATE_HOME:-$HOME/.local/state}/potok-agent-releases.json}
MAX=30 # versions per agent sent to the agent call; the rest are named but not read

# Stable releases of one agent, as JSON [{version, notes}], any order.
releases() {
  case $1 in
    claude)
      gh api repos/anthropics/claude-code/contents/CHANGELOG.md -H "Accept: application/vnd.github.raw" |
        jq -Rs '[split("\n## ")[1:][] | capture("^(?<version>[0-9]+\\.[0-9]+\\.[0-9]+)[^\n]*\n(?<notes>[\\s\\S]*)")]' ;;
    codex) github openai/codex rust-v 3 ;;
    opencode) github anomalyco/opencode v 1 ;;
    pi) github earendil-works/pi v 1 ;;
    agy)
      # agy fetches the changelog of every release, newer ones included, as "1.5.26:" headed sections.
      agy changelog 2>/dev/null |
        jq -Rs '[("\n" + .) | split("\n(?=[0-9]+\\.[0-9]+\\.[0-9]+:\n)"; null)[] | capture("^\n?(?<version>[0-9]+\\.[0-9]+\\.[0-9]+):\n(?<notes>[\\s\\S]*)")]' ;;
  esac
}

# Releases of GitHub <repo> tagged <prefix>X.Y.Z. Tags come from git, as codex has some 30 alphas per release;
# notes are fetched only for versions newer than $from.
github() {
  tags=$(git ls-remote --tags --refs "https://github.com/$1" | sed -n "s|.*refs/tags/$2\([0-9]*\.[0-9]*\.[0-9]*\)$|\1|p" |
    jq -R . | jq -sc 'sort_by(split(".") | map(tonumber)) | reverse')
  printf '%s' "$tags" | jq -r --arg from "$from" --argjson max "$MAX" 'def v: split(".") | map(tonumber);
    if $from == "" then empty else .[:$max][] | select(v > ($from | v)) end' |
    while read -r ver; do
      gh api "repos/$1/releases/tags/$2$ver" --jq .body | jq -Rs --arg v "$ver" '{version: $v, notes: .}'
    done | jq -s --argjson tags "$tags" '(map({(.version): .notes}) | add // {}) as $n | $tags | map({version: ., notes: $n[.]})'
}

find_new() {
  dir=$1
  cache=$(cat "$CACHE" 2>/dev/null || echo '{}')
  for a in $AGENTS; do
    from=$(jq -r --arg a "$a" --argjson c "$cache" 'def v: split(".") | map(tonumber);
      [.[$a], $c[$a] | values] | max_by(v) // empty' agent-versions.json)
    if [ -z "$from" ]; then
      jq -n --arg a "$a" '{agent: $a, error: "not in agent-versions.json"}'
      continue
    fi
    if ! list=$(releases "$a") || [ "$(printf '%s' "$list" | jq length)" = 0 ]; then
      jq -n --arg a "$a" '{agent: $a, error: "no release list"}'
      continue
    fi
    printf '%s' "$list" | jq --arg a "$a" --arg from "$from" --arg dir "$dir" --argjson max "$MAX" '
      def v: split(".") | map(tonumber);
      (sort_by(.version | v) | reverse) as $all
      | ($all[0].version) as $latest
      | [$all[] | select((.version | v) > ($from | v))] as $new
      | {agent: $a, from: $from, latest: $latest,
         new: [$new[].version], notes: (if $new == [] then null else "\($dir)/notes-\($a).md" end),
         text: ($new[:$max] | map("## \($a) \(.version)\n\n\(.notes)\n") | join("\n"))}'
  done | jq -s '{
      any: any(.[]; (.new // []) != []),
      agents: [.[] | select(.error | not) | del(.text)],
      errors: [.[] | select(.error)],
      notes: [.[] | select(.notes) | {file: .notes, text}]}' > "$dir/find.json"
  jq -r '.notes[] | [.file, .text] | @json' "$dir/find.json" | while read -r pair; do
    printf '%s' "$pair" | jq -r '.[1]' > "$(printf '%s' "$pair" | jq -r '.[0]')"
  done
  jq 'del(.notes)' "$dir/find.json"
}

bump() {
  versions=$(jq -n --slurpfile f "$1" --slurpfile a "$2" '[$a[0].agents[] | select(.verdict == "no_change") | .agent] as $ok
    | [$f[0].agents[] | select(.new != [] and (.agent | IN($ok[]))) | {(.agent): .latest}] | add // {}')
  if [ "$versions" = '{}' ]; then echo "nothing to bump"; return; fi
  list=$(printf '%s' "$versions" | jq -r 'to_entries | map("\(.key) \(.value)") | join(", ")')
  if [ "$3" != create ]; then echo "dry run: would bump agent-versions.json to $list"; return; fi
  # A fresh worktree of origin/main, so the checkout the run started in is not touched.
  branch=agent-versions-$(basename "$POTOK_RUN_DIR")
  wt=$POTOK_STEP_DIR/wt
  git fetch -q origin main
  git worktree add -q -b "$branch" "$wt" origin/main
  jq --argjson v "$versions" '. + $v' "$wt/agent-versions.json" > "$wt/agent-versions.json.tmp"
  mv "$wt/agent-versions.json.tmp" "$wt/agent-versions.json"
  if git -C "$wt" diff --quiet; then # main has them already
    echo "agent-versions.json on main already has $list"
    git worktree remove --force "$wt" && git branch -q -D "$branch"
    return
  fi
  git -C "$wt" commit -q -am "Bump agent-versions.json: $list"
  git -C "$wt" push -q -u origin "$branch"
  url=$(cd "$wt" && gh pr create --base main --head "$branch" --title "Bump agent-versions.json: $list" \
    --body "The release notes up to these versions need no change in potok, by \`.potok/agent_releases.yaml\` run $(basename "$POTOK_RUN_DIR"). Its analysis is in that run's analyze step (\`potok show $(basename "$POTOK_RUN_DIR") --step analyze\`). Merge after a look, or after a smoke run of the agent.")
  echo "$url"
  echo "pull request: Bump agent-versions.json: $list $url" >> "$POTOK_RUN_DIR/created.txt"
  git worktree remove --force "$wt"
  git branch -q -D "$branch"
}

record() {
  mkdir -p "$(dirname "$CACHE")"
  old=$(cat "$CACHE" 2>/dev/null || echo '{}')
  jq --argjson old "$old" '$old + ([.agents[] | {(.agent): .latest}] | add // {})' "$1" > "$CACHE.tmp"
  mv "$CACHE.tmp" "$CACHE"
  cat "$CACHE"
}

case ${1:-} in
  find) find_new "$2" ;;
  bump) bump "$2" "$3" "$4" ;;
  record) record "$2" ;;
  *) echo "usage: $0 find <dir> | bump <find.json> <analyze.json> <mode> | record <find.json>" >&2; exit 2 ;;
esac
