#!/usr/bin/env bash
# new-prototype.sh: makes a new prototype folder from the factory kit.
#
#   ./new-prototype.sh <name> [parent-dir] [--spec <file>] [--codebase <folder or git link>]
#
# <name>        lower-case letters, digits and dashes, 2 to 41 characters, starting with a
#               letter or digit (for example: team-lunch-poll).
# [parent-dir]  where to put the folder. Default: the "prototypes" folder inside the kit.
# --spec <file> a spec bundle from the Idea to Build web app: one Markdown file (build.md) or a
#               .zip. It becomes SPEC.md and spec/ in the new folder. A bad bundle is refused
#               before anything is made. The kit's spec check then runs and its result is printed.
# --codebase <folder or git link>
#               an existing codebase to build on. A git link is cloned (latest commit only) to a
#               temp folder first. The code is copied into codebase/, a read-only reference. A git
#               link, or a folder that is the top of a git repo, gives exactly the files git lists:
#               its committed files plus new files its .gitignore does not exclude. Any other
#               folder is copied whole, without .git, installed packages, build output folders at
#               its top and files its own .gitignore lists. Either way .env files, keys and other
#               secret files, links and files over 5 MB are left out, and each one is named. The
#               factory studies the code before planning. tools/import.js does the checking and
#               copying.
#
# It copies template/ (hidden files too) and the kit's library/ folder (if there is one), adds
# the spec and the codebase, starts a git repo on branch "main", runs "node factory/fac.js init"
# (which moves the review answer key out of the folder, so it never enters git), makes the first
# commit with everything in it, runs init again to check the repo, and prints the next steps.
# Works with the bash that ships with macOS (3.2) and on Linux.

set -euo pipefail

usage() {
  echo "Usage: ./new-prototype.sh <name> [parent-dir] [--spec <file>] [--codebase <folder or git link>]"
  echo "  <name>: lower-case letters, digits and dashes, like team-lunch-poll"
  echo "  [parent-dir]: where to make the folder (default: the kit's prototypes folder)"
  echo "  --spec <file>: a spec from the Idea to Build web app (build.md or a .zip); it becomes"
  echo "      SPEC.md and spec/ in the new folder, and the spec check runs"
  echo "  --codebase <folder or git link>: an existing codebase to build on; a cleaned copy goes"
  echo "      into codebase/ (read-only for agents), and the factory studies it before planning"
}

fail() {
  echo "" >&2
  echo "Stopped: $1" >&2
  exit 1
}

# --- Read the arguments ----------------------------------------------------------------
NAME=""
PARENT=""
NPOS=0
SPEC_FILE=""
CODEBASE=""
need_value() {
  if [ "$2" -lt 2 ]; then
    echo "Stopped: $1 needs a value." >&2
    usage >&2
    exit 1
  fi
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --spec) need_value "$1" "$#"; SPEC_FILE="$2"; shift 2 ;;
    --spec=*) SPEC_FILE="${1#--spec=}"; shift ;;
    --codebase) need_value "$1" "$#"; CODEBASE="$2"; shift 2 ;;
    --codebase=*) CODEBASE="${1#--codebase=}"; shift ;;
    -*) echo "Stopped: unknown option $1" >&2; usage >&2; exit 1 ;;
    *)
      NPOS=$((NPOS + 1))
      if [ "$NPOS" -eq 1 ]; then NAME="$1"; elif [ "$NPOS" -eq 2 ]; then PARENT="$1"; else usage >&2; exit 1; fi
      shift
      ;;
  esac
done
if [ "$NPOS" -lt 1 ]; then
  usage >&2
  exit 1
fi
# A leading ~/ means the home folder, also in --spec=~/... where the shell leaves it alone.
case "$SPEC_FILE" in "~/"*) SPEC_FILE="$HOME/${SPEC_FILE#\~/}" ;; esac
case "$CODEBASE" in "~/"*) CODEBASE="$HOME/${CODEBASE#\~/}" ;; esac

# The kit folder is wherever this script lives, even when run from somewhere else.
KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEMPLATE="$KIT_DIR/template"
IMPORT="$KIT_DIR/tools/import.js"
PARENT="${PARENT:-$KIT_DIR/prototypes}"

# --- Check the name ------------------------------------------------------------------
if ! [[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]]; then
  fail "\"$NAME\" is not a valid name. Use 2 to 41 lower-case letters, digits and dashes, starting with a letter or digit. Example: team-lunch-poll"
fi

# --- Check the tools -----------------------------------------------------------------
command -v git >/dev/null 2>&1 || fail "git is not installed. On a Mac, run: xcode-select --install"
command -v node >/dev/null 2>&1 || fail "Node.js is not installed. Install version 20 or newer from https://nodejs.org"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [ "$NODE_MAJOR" -lt 20 ]; then
  fail "Node.js 20 or newer is needed; this Mac has $(node -v 2>/dev/null || echo 'an unknown version'). Install a newer one from https://nodejs.org"
fi

# git version, like "git version 2.39.3 (Apple Git-146)" -> major 2, minor 39.
GIT_VERSION="$(git --version | sed -E 's/^git version ([0-9]+)\.([0-9]+).*/\1 \2/')"
GIT_MAJOR="${GIT_VERSION% *}"
GIT_MINOR="${GIT_VERSION#* }"
if ! [[ "$GIT_MAJOR" =~ ^[0-9]+$ && "$GIT_MINOR" =~ ^[0-9]+$ ]]; then
  fail "could not read the git version from: $(git --version)"
fi
if [ "$GIT_MAJOR" -lt 2 ] || { [ "$GIT_MAJOR" -eq 2 ] && [ "$GIT_MINOR" -lt 40 ]; }; then
  fail "git 2.40 or newer is needed; this Mac has $(git --version). Update it (for example: brew install git) and try again."
fi

[ -d "$TEMPLATE" ] || fail "the kit's template folder is missing: $TEMPLATE"
[ -f "$TEMPLATE/factory/fac.js" ] || fail "the kit looks incomplete: $TEMPLATE/factory/fac.js is missing"
if [ -n "$SPEC_FILE" ] || [ -n "$CODEBASE" ]; then
  [ -f "$IMPORT" ] || fail "the kit looks incomplete: $IMPORT is missing"
fi

# --- Check the folder name before doing any work --------------------------------------
mkdir -p "$PARENT" || fail "could not make the folder $PARENT"
PARENT="$(cd "$PARENT" && pwd -P)"
TARGET="$PARENT/$NAME"

if [ -e "$TARGET" ]; then
  fail "$TARGET already exists. Pick another name or move the old folder away first."
fi

# Temp work (the checked spec, a cloned codebase) goes here and is removed at the end.
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/new-prototype.XXXXXX")" || fail "could not make a temp folder"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

# --- Check the spec bundle (nothing is made when it is refused) ------------------------
if [ -n "$SPEC_FILE" ]; then
  [ -f "$SPEC_FILE" ] || fail "the spec file $SPEC_FILE does not exist"
  SPEC_FILE="$(cd "$(dirname "$SPEC_FILE")" && pwd -P)/$(basename "$SPEC_FILE")"
  echo ""
  # A refusal prints its own "Stopped: ..." line with the reasons.
  if [ -n "$CODEBASE" ]; then
    node "$IMPORT" spec "$SPEC_FILE" "$WORK_DIR/spec" --codebase-given || exit 1
  else
    node "$IMPORT" spec "$SPEC_FILE" "$WORK_DIR/spec" || exit 1
  fi
fi

# --- Find the codebase (a folder, or a git link cloned to the temp folder) --------------
# CODEBASE_GIT=yes: copy exactly the files git lists (a clone, or a folder that is the top of a
# git repo), so its .gitignore and .git/info/exclude rules apply, and files it commits on purpose
# (a build/ folder, a config file its .gitignore would match) are kept.
CODEBASE_SRC=""
CODEBASE_GIT=""
if [ -n "$CODEBASE" ]; then
  if [ -d "$CODEBASE" ]; then
    CODEBASE_SRC="$(cd "$CODEBASE" && pwd -P)"
    if [ -e "$CODEBASE_SRC/.git" ]; then
      CB_TOP="$(git -C "$CODEBASE_SRC" rev-parse --show-toplevel 2>/dev/null || true)"
      if [ -n "$CB_TOP" ] && [ "$(cd "$CB_TOP" 2>/dev/null && pwd -P)" = "$CODEBASE_SRC" ]; then
        CODEBASE_GIT="yes"
      fi
    fi
  else
    case "$CODEBASE" in
      https://*|http://*|ssh://*|git://*|file://*|git@*:*)
        echo ""
        echo "Cloning $CODEBASE (latest commit only) ..."
        # Without git-lfs, files a repo keeps in Git LFS arrive as small pointer files (fine for a
        # reference copy) instead of stopping the clone.
        if git lfs version >/dev/null 2>&1; then
          GIT_TERMINAL_PROMPT=0 git clone --depth 1 --no-tags --quiet -- "$CODEBASE" "$WORK_DIR/codebase-clone" \
            || fail "could not clone $CODEBASE (see the message above). Check the link and your access, then run this again. Nothing was made."
        else
          GIT_TERMINAL_PROMPT=0 git -c filter.lfs.required=false -c filter.lfs.process= -c filter.lfs.smudge= -c filter.lfs.clean= \
            clone --depth 1 --no-tags --quiet -- "$CODEBASE" "$WORK_DIR/codebase-clone" \
            || fail "could not clone $CODEBASE (see the message above). Check the link and your access, then run this again. Nothing was made."
        fi
        CODEBASE_SRC="$(cd "$WORK_DIR/codebase-clone" && pwd -P)"
        CODEBASE_GIT="yes"
        ;;
      *) fail "--codebase: no folder at $CODEBASE, and it is not a git link (https://..., git@...:..., ssh://...). Nothing was made." ;;
    esac
  fi
  case "$TARGET/" in
    "$CODEBASE_SRC/"*) fail "the new folder $TARGET would be inside the codebase $CODEBASE_SRC. Pick another parent folder. Nothing was made." ;;
  esac
fi

# --- Make the folder -----------------------------------------------------------------
# Copy everything in template/, hidden files included ("/." copies the contents).
cp -R "$TEMPLATE/." "$TARGET" || fail "could not copy the template into $TARGET"

# The kit's frontend library (UI parts agents may copy from) goes in as library/.
if [ -d "$KIT_DIR/library" ]; then
  cp -R "$KIT_DIR/library" "$TARGET/library" || fail "could not copy the kit's library folder into $TARGET"
fi

# The kit's own test suite (factory/test/) stays in the kit: a bare "node --test" in the
# prototype (or in its gate and train worktrees) would otherwise run it. Leftovers from an old
# build never belong in a new folder either.
rm -rf "$TARGET/factory/test" "$TARGET/factory/state" "$TARGET/.factory" "$TARGET/.claude/worktrees" "$TARGET/node_modules"
find "$TARGET" -name ".DS_Store" -type f -exec rm -f {} + 2>/dev/null || true

# The checked spec replaces the template's SPEC.md form; its spec/ files join spec/README.md.
if [ -n "$SPEC_FILE" ]; then
  cp -R "$WORK_DIR/spec/." "$TARGET/" || fail "could not copy the spec into $TARGET. Delete the folder and run this script again."
fi

if [ -n "$CODEBASE_SRC" ]; then
  echo ""
  if [ -n "$CODEBASE_GIT" ]; then
    node "$IMPORT" codebase "$CODEBASE_SRC" "$TARGET/codebase" --git \
      || fail "copying the codebase into $TARGET/codebase failed (see above). Delete $TARGET and run this script again."
  else
    node "$IMPORT" codebase "$CODEBASE_SRC" "$TARGET/codebase" \
      || fail "copying the codebase into $TARGET/codebase failed (see above). Delete $TARGET and run this script again."
  fi
fi

# The kit version, from the template's config (falls back to 1.0.0).
KIT_VERSION="$(node -e '
  try { const c = require(process.argv[1]); process.stdout.write(String(c.kit_version || "1.0.0")); }
  catch (e) { process.stdout.write("1.0.0"); }
' "$TARGET/factory/config.json")"

# --- Start the git repo --------------------------------------------------------------
cd "$TARGET"
git init -q -b main || fail "git init failed in $TARGET. Delete the folder and run this script again."

# Commits need a name and an email. If this Mac has none set, use neutral ones for this repo only.
if [ -z "$(git config user.name || true)" ] || [ -z "$(git config user.email || true)" ]; then
  git config user.name "Factory"
  git config user.email "factory@localhost"
fi

# codebase/ is only a reference copy, so this repo never uses Git LFS: files a .gitattributes in it
# sends to LFS are stored as plain files. Otherwise a Mac whose git setup requires git-lfs without
# having it installed could not add them, and every builder's checkout would fail later too.
if [ -d "$TARGET/codebase" ]; then
  { git config filter.lfs.required false && git config filter.lfs.process "" \
    && git config filter.lfs.clean "" && git config filter.lfs.smudge ""; } \
    || fail "could not turn Git LFS off in $TARGET. Delete the folder and run this script again."
fi

# --- Set up the factory state, before anything is committed ---------------------------
# fac init makes the (git-ignored) state folder and moves the gold answers (the answer key for
# the reviewers' calibration) from factory/calibration/ into the hidden factory/state/gold/.
# It runs before the first "git add", so the answers never enter git. With no commit yet it may
# only say that branch main does not exist yet; that is expected here.
if ! INIT_OUT="$(node factory/fac.js init 2>&1)"; then
  echo "$INIT_OUT" >&2
  fail "\"node factory/fac.js init\" failed in $TARGET (output above). Nothing was committed. Delete the folder, fix the problem and run this script again."
fi
INIT_CHECK="$(printf '%s' "$INIT_OUT" | node -e '
  let t = ""; process.stdin.on("data", (b) => { t += b; }).on("end", () => {
    let j = null; try { j = JSON.parse(t); } catch (e) { process.stdout.write("bad"); return; }
    const probs = Array.isArray(j.problems) ? j.problems : [];
    const onlyNoMain = probs.length > 0 && probs.every((p) => /branch main does not exist yet/.test(String(p)));
    process.stdout.write(j.ok === true || onlyNoMain ? "ok" : "bad");
  });
')"
if [ "$INIT_CHECK" != "ok" ]; then
  echo "$INIT_OUT" >&2
  fail "\"node factory/fac.js init\" did not report ok in $TARGET (output above). Nothing was committed. Delete the folder, fix the problem and run this script again."
fi
if [ -e "$TARGET/factory/calibration/gold.json" ]; then
  fail "\"node factory/fac.js init\" left the gold answers in factory/calibration/gold.json, so they would enter git. Nothing was committed. Check that the kit is complete, delete $TARGET and run this script again."
fi

# A plain folder copy (not from git's file list): files the codebase's own .gitignore lists (local
# settings, logs, generated files) never enter git, so remove them from codebase/ too. Then
# codebase/ holds exactly what every builder's copy of main holds.
if [ -d "$TARGET/codebase" ] && [ -z "$CODEBASE_GIT" ]; then
  IGNORED="$(git ls-files --others --ignored --exclude-standard --directory -- codebase)" \
    || fail "git could not list the ignored files in $TARGET/codebase. Delete $TARGET and run this script again."
  if [ -n "$IGNORED" ]; then
    git clean -fdXq -- codebase || fail "could not remove the ignored files from $TARGET/codebase. Delete $TARGET and run this script again."
    echo "Removed these again, because the codebase's own .gitignore lists them (local or generated files):"
    printf '%s\n' "$IGNORED" | awk -v max=10 'NR <= max { print "  - " $0 } END { if (NR > max) print "  (and " NR - max " more)" }'
  fi
fi

# Everything (library/, codebase/, SPEC.md, spec/) goes into the first commit, so main starts
# clean and the train's clean-main check passes. A copy from git's file list may hold files that
# its .gitignore matches but the repo commits on purpose, so codebase/ is added in full.
git add -A \
  || fail "the folder $TARGET was made, but git could not add its files (see the message above). Delete $TARGET and run this script again."
if [ -d "$TARGET/codebase" ] && [ -n "$CODEBASE_GIT" ]; then
  git add -f -- codebase \
    || fail "the folder $TARGET was made, but git could not add codebase/ (see the message above). Delete $TARGET and run this script again."
fi
# gpgsign off for this one commit, so a signing setup that needs a password cannot block it.
git -c commit.gpgsign=false commit -q -m "factory: start $NAME from kit $KIT_VERSION" \
  || fail "the folder $TARGET was made, but the first git commit failed (see the message above). Delete $TARGET and run this script again."

# --- Check the repo now that main exists ---------------------------------------------
if ! INIT_OUT="$(node factory/fac.js init 2>&1)"; then
  echo "$INIT_OUT" >&2
  fail "the folder and its first commit were made, but \"node factory/fac.js init\" failed (output above). Fix the problem, then run it again inside $TARGET"
fi
case "$INIT_OUT" in
  *'"ok":true'*) ;;
  *)
    echo "$INIT_OUT" >&2
    fail "the folder and its first commit were made, but \"node factory/fac.js init\" did not report ok (output above). Run it again inside $TARGET"
    ;;
esac
if [ -n "$(git ls-files -- factory/calibration factory/state)" ]; then
  fail "the first commit holds factory/calibration or factory/state files: the review answers must never be in git. Delete $TARGET and run this script again."
fi
if [ -n "$(git status --porcelain)" ]; then
  fail "the first commit left files out (git status is not clean in $TARGET). Delete the folder and run this script again."
fi

# --- Check an imported spec ------------------------------------------------------------
SPEC_OK="none"
if [ -n "$SPEC_FILE" ]; then
  SPEC_OUT="$(node factory/fac.js spec check 2>&1 || true)"
  SPEC_SUMMARY="$(printf '%s' "$SPEC_OUT" | node -e '
    let t = ""; process.stdin.on("data", (b) => { t += b; }).on("end", () => {
      let j = null; try { j = JSON.parse(t); } catch (e) { console.log("bad"); console.log("  - the spec check gave no result: " + t.slice(0, 300)); return; }
      const n = (l) => (Array.isArray(l) ? l.length : 0);
      if (j.ok === true) {
        const lim = j.limits || {};
        const parts = [n(j.done_means) + " done-means items", n(j.rules) + " rules"];
        if (lim.max_cards !== null && lim.max_cards !== undefined) parts.push("at most " + lim.max_cards + " cards");
        if (lim.max_hours !== null && lim.max_hours !== undefined) parts.push("at most " + lim.max_hours + " hours");
        console.log("ok");
        console.log("Spec check: passed (" + parts.join(", ") + ").");
      } else {
        console.log("bad");
        for (const p of (j.problems || [j.error || "unknown problem"]).slice(0, 12)) console.log("  - " + p);
      }
      for (const w of (j.warnings || []).slice(0, 5)) console.log("  note: " + w);
    });
  ')"
  SPEC_OK="$(printf '%s\n' "$SPEC_SUMMARY" | head -n 1)"
  echo ""
  if [ "$SPEC_OK" = "ok" ]; then
    printf '%s\n' "$SPEC_SUMMARY" | tail -n +2
  else
    echo "Warning: the spec check found problems. The folder was made, but the factory will not plan until SPEC.md is fixed:"
    printf '%s\n' "$SPEC_SUMMARY" | tail -n +2
  fi
fi

# --- Next steps ----------------------------------------------------------------------
echo ""
echo "Made a new prototype folder:"
echo "  $TARGET"
echo "  (git repo on branch main, first commit: \"factory: start $NAME from kit $KIT_VERSION\")"
if [ -d "$TARGET/library" ]; then
  echo "  library/: the kit's frontend parts, for agents to copy from"
fi
if [ -d "$TARGET/codebase" ]; then
  echo "  codebase/: a read-only copy of your codebase; the factory studies it before planning"
fi
echo ""
echo "Next steps:"
echo ""
if [ "$SPEC_OK" = "ok" ]; then
  echo "  1. Read the spec once more if you like (it passed the check):"
  echo "       $TARGET/SPEC.md"
elif [ "$SPEC_OK" = "none" ]; then
  echo "  1. Write the spec. Open this file and replace every <placeholder>:"
  echo "       $TARGET/SPEC.md"
  echo "     Put any design page or diagram in the spec/ folder and point to it from SPEC.md."
  echo "     No need to commit them: the factory commits SPEC.md and spec/ when it saves the plan."
  echo "     Guide: $KIT_DIR/docs/writing-a-spec.md"
  echo "     Example: $KIT_DIR/examples/team-lunch-poll/SPEC.md"
else
  echo "  1. Fix the problems listed above in this file (or ask Claude to help, before the build):"
  echo "       $TARGET/SPEC.md"
  echo "     Check it with: node factory/fac.js spec check"
fi
cat <<EOF

  2. Open the folder in Claude Code and choose the Opus model.
       Desktop app: open the Code tab, choose this folder, pick Opus.
       Terminal:    cd "$TARGET"
                    claude --model opus

  3. Type this as a plain message:
       build the prototype and run its workflows

EOF
