#!/usr/bin/env bash
# The scaffold every case runs, from the run's empty working directory: a
# checkout of the pinned head, with the pinned base beside it, and nothing
# from the current main.
#
#   checkout.sh <repo> <base> <head> <branch> <base-ref> [<excluded>...]
#
# <repo> is the local clone `scripts/eval-prompts.ts` already fetched both
# commits into. Fetched by SHA, which a local upload-pack serves only when told
# it may, so no ref is added to that clone. The branch is checked out at the
# head, `origin/<branch>` points at the head and `origin/<base-ref>` at the
# base, the refs a runner's checkout has, and a local <base-ref> branch at the
# base as well, so `git diff <base-ref>...HEAD`, which the review prompt
# prints, runs in a replay (#760). The dependencies are a copy of the
# clone's own where the lockfile matches, so a run that installs something
# cannot change the clone's, and are installed from the lockfile, dev
# dependencies included, where it does not. The release tags the head can
# reach come from the clone too. Each <excluded> path is added to the checkout's .git/info/exclude
# before the run: a fix replay's output file (#1008), which the run writes at
# the root and which is no part of its change, so the untracked files the
# replay note has it print, and the diff the graders read, never show it.
set -euo pipefail

repo=$1 base=$2 head=$3 branch=$4 base_ref=$5
shift 5

git init -q .
git -c protocol.file.allow=always fetch -q --no-tags \
  --upload-pack='git -c uploadpack.allowAnySHA1InWant=true upload-pack' \
  "$repo" "$base" "$head"

# The domain model's rename (#959). Every case's base predates it: a root
# CONTEXT.md and no GLOSSARY.md, which a prompt that reads only GLOSSARY.md
# would review with no domain model. Where the base is so, the base and each
# of the pull request's commits with a root CONTEXT.md file and no GLOSSARY.md
# are replaced (`git replace`) by the same commit, parents and all, whose tree
# has GLOSSARY.md holding the file and CONTEXT.md a committed symbolic link to
# it, the state this repository is in during the cutover. A prompt reading
# either name finds it, in history as on disk. Every commit keeps its SHA, so
# a pinned SHA a case's inputs name (the reviewed head in a fix round's
# DIFF_SCOPE, the replay note's HEAD) names the commit the checkout has, and
# `git diff <base-ref>...HEAD`, or from any pinned commit, prints what it
# printed before, but that an edit to CONTEXT.md shows on GLOSSARY.md. The
# replacements are deterministic: the same pins give the same objects.
is_file() { # <commit> <path>: the path is a regular file at the commit's root.
  case "$(git ls-tree "$1" -- "$2")" in 100644\ * | 100755\ *) return 0 ;; *) return 1 ;; esac
}
if is_file "$base" CONTEXT.md && [ -z "$(git ls-tree "$base" -- GLOSSARY.md)" ]; then
  link=$(printf %s GLOSSARY.md | git hash-object -w --stdin)
  # The base, the head, and every commit between them and their merge-bases.
  bounds=$(git merge-base --all "$base" "$head" | sed 's/.*/^&^@/')
  # shellcheck disable=SC2086 # each bound is one word
  for commit in $(git rev-list "$base" "$head" $bounds); do
    if ! is_file "$commit" CONTEXT.md || [ -n "$(git ls-tree "$commit" -- GLOSSARY.md)" ]; then continue; fi
    entry=$(git ls-tree "$commit" -- CONTEXT.md)
    mode=${entry%% *} oid=$(git rev-parse "$commit:CONTEXT.md")
    tree=$(
      {
        git ls-tree -z "$commit" | grep -zv $'\tCONTEXT\.md$' || true
        printf '%s blob %s\tGLOSSARY.md\0' "$mode" "$oid"
        printf '120000 blob %s\tCONTEXT.md\0' "$link"
      } | git mktree -z
    )
    # The commit as it was, but its tree.
    replacement=$(git cat-file commit "$commit" | sed "1s/^tree .*/tree $tree/" | git hash-object -t commit -w --stdin)
    git replace "$commit" "$replacement"
  done
fi

# The release tags the head can reach, and no later one, which would show a
# run the fix it is being tested on (#723). Some of this repository's tests
# name a release tag, and fail with `invalid object name` without it. Fetched
# by name from the clone, so an annotated tag keeps its tag object; the clone's
# own tags are the ones carried, so a clone with none gives a checkout with none.
refspecs=()
while IFS= read -r tag; do
  refspecs+=("refs/tags/$tag:refs/tags/$tag")
done < <(git -C "$repo" tag --merged "$head")
if [ "${#refspecs[@]}" -gt 0 ]; then
  git -c protocol.file.allow=always fetch -q --no-tags "$repo" "${refspecs[@]}"
fi

git update-ref "refs/remotes/origin/$base_ref" "$base"
git update-ref "refs/remotes/origin/$branch" "$head"
git checkout -q -b "$branch" "$head"
git branch "$base_ref" "$base"
git config user.name "eval"
git config user.email "eval@example.invalid"
mkdir -p .git/info
for excluded in "$@"; do
  printf '%s\n' "$excluded" >>.git/info/exclude
done

if cmp -s package-lock.json "$repo/package-lock.json" && [ -d "$repo/node_modules" ]; then
  cp -R "$repo/node_modules" node_modules
else
  # `--include=dev` answers the eval tool, not this repository (#723): on Claude
  # Code 2.1.346 a scaffold's `npm ci` installed 8 packages, not 66, as it does
  # with NODE_ENV=production, so the runs had no vitest and no tsc. That the
  # tool sets that variable is inferred: its docs say a scaffold gets "a few
  # constants" and do not list them. No upstream report of it was found. It can
  # go once a scaffold's environment is documented to leave the dev
  # dependencies in, or a run's checkout shows them installed without it.
  npm ci --include=dev --ignore-scripts --no-audit --no-fund >/dev/null
fi
