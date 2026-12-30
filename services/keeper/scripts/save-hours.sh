#!/usr/bin/env bash
# Adds newly read hours to a checkout of the keeper-data branch and pushes them.
#
#   save-hours.sh <folder with new hours> <checkout of keeper-data>
#
# This is the only step of the keeper that can write to the repository, so
# it takes nothing on trust: only files that look like an hour or a note
# about one, only small ones, and never in place of one that is already there.
set -euo pipefail
# In some languages [a-z] also means capital letters.
export LC_ALL=C

new=$1
data=$2
readonly HOUR_FILE='^[a-z0-9]+/[0-9]{4}-[0-9]{2}-[0-9]{2}/[0-9]+\.(json|disagreed)$'
readonly MAX_BYTES=8192

fail() {
  printf '::error::%s\n' "$1"
  exit 1
}

[[ -d $new ]] || fail "There is no folder with new hours."
[[ -d $data/.git ]] || fail "There is no checkout of the keeper-data branch."

hours=()
while IFS= read -r -d '' path; do
  name=${path#"$new"/}
  if ! [[ $name =~ $HOUR_FILE && -f $path && ! -L $path ]] || (($(wc -c <"$path") > MAX_BYTES)); then
    fail "Nothing was saved, because this is not an hour file: $(printf '%q' "$name")"
  fi
  hours+=("$name")
done < <(find "$new" ! -type d -print0)

for name in ${hours[@]+"${hours[@]}"}; do
  # Already saved, for example when an old run is started again by hand.
  [[ -e $data/$name ]] && continue
  mkdir -p "$data/${name%/*}"
  cp "$new/$name" "$data/$name"
  git -C "$data" add -- "$name"
done

count=$(git -C "$data" diff --cached --name-only | wc -l | tr -d ' ')
if ((count == 0)); then
  echo "Nothing new to save."
  exit 0
fi

git -C "$data" \
  -c user.name='github-actions[bot]' \
  -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit --quiet -m "Files added: $count"

# No merging here. Runs never overlap, and if somebody else has pushed in
# between, the next run reads these hours again.
for pause in 0 5 20; do
  sleep "$pause"
  if git -C "$data" push --quiet origin HEAD:refs/heads/keeper-data; then
    echo "Files added: $count"
    exit 0
  fi
done
fail "The new hours could not be pushed. The next run reads them again."
