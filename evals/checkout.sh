#!/usr/bin/env bash
# The scaffold every case runs, from the run's empty working directory: a
# checkout of the pinned head, with the pinned base beside it, and nothing
# from the current main.
#
#   checkout.sh <repo> <base> <head> <branch> <base-ref>
#
# <repo> is the local clone `scripts/eval-prompts.ts` already fetched both
# commits into. Fetched by SHA, which a local upload-pack serves only when told
# it may, so no ref is added to that clone. The branch is checked out at the
# head, `origin/<branch>` points at the head and `origin/<base-ref>` at the
# base, the refs a runner's checkout has, and a local <base-ref> branch at the
# base as well, so `git diff <base-ref>...HEAD`, which the review prompt
# prints, runs in a replay (#760). The dependencies are a copy of the
# clone's own where the lockfile matches, so a run that installs something
# cannot change the clone's, and are installed from the lockfile where it does
# not.
set -euo pipefail

repo=$1 base=$2 head=$3 branch=$4 base_ref=$5

git init -q .
git -c protocol.file.allow=always fetch -q --no-tags \
  --upload-pack='git -c uploadpack.allowAnySHA1InWant=true upload-pack' \
  "$repo" "$base" "$head"

# The domain model's rename (#959). Every case's base predates it: a root
# CONTEXT.md and no GLOSSARY.md, which a prompt that reads only GLOSSARY.md
# would review with no domain model. Where the base is so, the base and each
# of the pull request's commits are replayed rewritten, ancestry kept: in each
# commit with a root CONTEXT.md file and no GLOSSARY.md, GLOSSARY.md holds the
# file and CONTEXT.md is a committed symbolic link to it, the state this
# repository is in during the cutover. A prompt reading either name finds it,
# in history as on disk, and `git diff <base-ref>...HEAD` prints what it
# printed before, but that an edit to CONTEXT.md shows on GLOSSARY.md. The
# rewrite is deterministic: the same pins give the same commits.
is_file() { # <commit> <path>: the path is a regular file at the commit's root.
  case "$(git ls-tree "$1" -- "$2")" in 100644\ * | 100755\ *) return 0 ;; *) return 1 ;; esac
}
if is_file "$base" CONTEXT.md && [ -z "$(git ls-tree "$base" -- GLOSSARY.md)" ]; then
  link=$(printf %s GLOSSARY.md | git hash-object -w --stdin)
  map=$(mktemp)
  trap 'rm -f "$map"' EXIT
  # The base, the head, and every commit between them and their merge-bases.
  bounds=$(git merge-base --all "$base" "$head" | sed 's/.*/^&^@/')
  # shellcheck disable=SC2086 # each bound is one word
  for commit in $(git rev-list --reverse --topo-order "$base" "$head" $bounds); do
    tree=$(git rev-parse "$commit^{tree}")
    if is_file "$commit" CONTEXT.md && [ -z "$(git ls-tree "$commit" -- GLOSSARY.md)" ]; then
      entry=$(git ls-tree "$commit" -- CONTEXT.md)
      mode=${entry%% *} oid=$(git rev-parse "$commit:CONTEXT.md")
      tree=$(
        {
          git ls-tree -z "$tree" | grep -zv $'\tCONTEXT\.md$' || true
          printf '%s blob %s\tGLOSSARY.md\0' "$mode" "$oid"
          printf '120000 blob %s\tCONTEXT.md\0' "$link"
        } | git mktree -z
      )
    fi
    # The commit as it was, but its tree and its parents rewritten.
    rewritten=$(git cat-file commit "$commit" | awk -v header=1 -v tree="$tree" -v map="$map" '
      BEGIN { while ((getline line < map) > 0) { split(line, pair, " "); to[pair[1]] = pair[2] } }
      header && /^tree / { print "tree " tree; next }
      header && /^parent / { print "parent " (($2 in to) ? to[$2] : $2); next }
      header && /^$/ { header = 0 }
      { print }
    ' | git hash-object -t commit -w --stdin)
    echo "$commit $rewritten" >>"$map"
  done
  base=$(awk -v c="$base" '$1 == c { print $2 }' "$map")
  head=$(awk -v c="$head" '$1 == c { print $2 }' "$map")
fi

git update-ref "refs/remotes/origin/$base_ref" "$base"
git update-ref "refs/remotes/origin/$branch" "$head"
git checkout -q -b "$branch" "$head"
git branch "$base_ref" "$base"
git config user.name "eval"
git config user.email "eval@example.invalid"

if cmp -s package-lock.json "$repo/package-lock.json" && [ -d "$repo/node_modules" ]; then
  cp -R "$repo/node_modules" node_modules
else
  npm ci --ignore-scripts --no-audit --no-fund >/dev/null
fi
