#!/usr/bin/env bash
# run-in-linux.sh: run one fleet check script inside a pinned Linux Docker image, so a check that cannot
# complete natively (Windows host: Linux-only native wheels in a Lambda zip, mutmut) still gives a real result.
#
# Usage: run-in-linux.sh [options] -- <check> [check args...]
#   <check>          a script in scripts/checks (mutation-diff.js, handler-import-smoke.py, env-leak-scan.js, ...);
#                    .js runs under node 22, .py under python 3.12, .sh under bash. A bare name, no path.
#   --repo DIR       the target repo (default: the git toplevel of the cwd). Mounted READ-ONLY at /src and copied
#                    to /work inside the container (the check runs there, cwd /work, so it may write freely and
#                    the host repo is never touched). A worktree's .git file is handled.
#   --mount DIR[:NAME]  extra host dir, READ-ONLY at /mnt/NAME (NAME defaults to the dir's basename), e.g. a
#                    downloaded build artifact. Repeatable.
#   --out DIR        scratch output dir, the only writable mount, at /out (default: a new temp dir; its path is
#                    printed on stderr). Tell the check to write there, e.g. --out /out.
#   --pre CMD        shell command run in /work before the check (e.g. pip install -r requirements.txt mutmut==2.5.1).
#   --env K=V        set an env var in the container. Repeatable. Nothing else from the host env is passed.
#   --network        allow network. Default is none. Needed only by --pre installs: mutation-diff on a python
#                    project needs it once for its deps; handler-import-smoke, env-leak-scan, tests-first,
#                    sibling-sweep and standards-check do not. iam-simulate.sh needs AWS credentials, which are
#                    never mounted or passed: it is not supported here.
#   --dry-run        print the docker command and exit 0 (no Docker needed). For reading: run as printed it stops with exit 3,
#                    because the file list it needs in --out is written only by a real run.
# Paths the check receives are the container paths: --project /work, --artifact /mnt/<name>/..., --out /out.
# Mount rule (canonical paths only, compared after symlinks, junctions, .. and the /c, /cygdrive/c, /proc/cygdrive/c spellings resolve to
# one): a --mount source or --out target is accepted only if it is (i) the target repo or inside it, (ii) inside the OS temp directory
# tree (TMPDIR, TEMP, TMP) or (iii) outside your home directory and not a drive or filesystem root. Refused outright (exit 2): any UNC,
# //host/share or \\?\ form, the Docker socket and named pipe, a drive or filesystem root, the home directory or an ancestor of it,
# ~/.aws ~/.ssh ~/.gnupg ~/.docker ~/.config (and below) ~/.kube ~/.azure ~/.terraform.d ~/.claude, %APPDATA%, and %LOCALAPPDATA%
# outside the temp tree; this holds for --repo too, which under home (outside the temp tree) must also be a git work tree (a .git dir or
# file at the path). The credential refusal applies to the path as given AND to what it resolves to (a linked ~/.aws is refused, and so is its
# target). The runner's own
# scripts/checks mount and a worktree's shared .git folder are exempt and always read-only.
# Exit: the check's own 0 pass / 1 fail / 2 usage / 3 not run. 3 also covers a failed setup (Docker missing or daemon
# down, image build failed, docker exit 125/126/127 or a kill, a failing --pre, a failed copy into /work, a mounted folder that
# arrived empty or incomplete in the container, a folder you cannot read), never the check's result.
# Where to run it: a cloud session or a GitHub runner. On Eric's Mac, Docker runs the Colima profile "runner", which shares almost no
# folders, apparently on purpose, so the script reports not run (exit 3) there. Do not widen that profile's sharing for this script.
# Env: RUN_IN_LINUX_DOCKER overrides the docker binary (tests).
set -u

# No subshell for the script dir (a fork costs hundreds of ms on Git Bash): the helper resolves it. BASH_SOURCE may be a C:\ path.
HERE="${BASH_SOURCE[0]//\\//}"; case "$HERE" in */*) HERE="${HERE%/*}" ;; *) HERE="." ;; esac
DOCKER="${RUN_IN_LINUX_DOCKER:-docker}"
usage() { sed -n '2,/^# Env:/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "run-in-linux: $*" >&2; exit 2; }

repo=""; out=""; pre=""; network=0; dry=0; mounts=(); envs=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --repo)    [ $# -ge 2 ] || die "--repo needs a value"; repo="$2"; shift 2 ;;
    --out)     [ $# -ge 2 ] || die "--out needs a value"; out="$2"; shift 2 ;;
    --pre)     [ $# -ge 2 ] || die "--pre needs a value"; pre="$2"; shift 2 ;;
    --mount)   [ $# -ge 2 ] || die "--mount needs a value"; mounts+=("$2"); shift 2 ;;
    --env)     [ $# -ge 2 ] || die "--env needs K=V"
               case "$2" in [A-Za-z_]*=*) envs+=("$2") ;; *) die "--env needs K=V, got: $2" ;; esac; shift 2 ;;
    --network) network=1; shift ;;
    --dry-run) dry=1; shift ;;
    --) shift; break ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *)  break ;;
  esac
done
[ $# -ge 1 ] || die "no check named (usage: run-in-linux.sh [options] -- <check> [args...])"
check="$1"; shift
case "$check" in */*|*\\*|.*|-*) die "check must be a bare script name in scripts/checks, got: $check" ;; esac
[ -f "$HERE/$check" ] || die "no such check in $HERE: $check"
case "$check" in *.js) runner=node ;; *.py) runner=python3 ;; *.sh) runner=bash ;; *) die "unsupported check type: $check" ;; esac
[ "$check" = "iam-simulate.sh" ] && die "iam-simulate.sh needs AWS credentials, which are never mounted here; run it natively"

# Input validation BEFORE the helper runs: a value is one argument end to end, so none may carry a control character (newline,
# CR, tab; NUL cannot exist in an argument), and an explicit --mount NAME is [A-Za-z0-9_.-]+ and never a protocol key of the helper.
cntrl=$'

	'
hascntrl() { case "$1" in *[[:cntrl:]]*|*[$cntrl]*) return 0 ;; *) return 1 ;; esac; }
hascntrl "$repo" && die "--repo holds a control character (newline, CR, tab); refusing"
hascntrl "$out" && die "--out holds a control character (newline, CR, tab); refusing"
drive_re='^[A-Za-z]:[/\]'
for m in "${mounts[@]+"${mounts[@]}"}"; do
  hascntrl "$m" && die "--mount value holds a control character (newline, CR, tab); refusing"
  # DIR[:NAME]: a drive letter's colon is not the separator (same split as lib/mount-rules.js)
  mname=""
  if [[ "$m" =~ $drive_re ]]; then
    case "${m:2}" in *:*) mname="${m##*:}" ;; esac
  else
    case "$m" in *:*) mname="${m#*:}" ;; esac
  fi
  if [ -n "$mname" ]; then
    [[ "$mname" =~ ^[A-Za-z0-9_.-]+$ ]] || die "bad --mount name (allowed: letters, digits, _ . -): $mname"
    case "$mname" in image|here|repo|out|gitcommon|gitsha|mount|END|RIL1) die "--mount name is reserved: $mname" ;; esac
  fi
done

# Path canonicalisation and every accept/refuse decision (repo, each --mount, --out; home, temp, APPDATA, credential folders and what
# they resolve to) run in ONE node process, lib/mount-rules.js: on Git Bash each bash subshell, cygpath or `pwd -P` is a fork that
# costs hundreds of ms. Values go in as argv (never joined text). The answer is "RIL1", one key=value line per key, then "END";
# the runner accepts it only if exactly that (below), else it fails closed with exit 3. A refusal is "run-in-linux: <why>" on stderr, exit 2.
command -v node >/dev/null 2>&1 || die "node is required (the mount rules run in lib/mount-rules.js)"
# node is a Windows binary under Git Bash: give it the helper's own path as C:/..., converted here (no fork), because
# MSYS_NO_PATHCONV=1 (set for the user's paths, which must reach the helper untouched) also stops the conversion of /c/... paths.
HERE_N="$HERE"
case "${OSTYPE:-}" in
  msys*|cygwin*)
    case "$HERE" in
      /cygdrive/?/*) HERE_N="${HERE:10:1}:${HERE:11}" ;;
      /?/*) HERE_N="${HERE:1:1}:${HERE:2}" ;;
      /?) HERE_N="${HERE:1:1}:/" ;;
      /*) HERE_N="$(cd "$HERE" 2>/dev/null && pwd -W)" || HERE_N="$HERE" ;; # no cygpath: its argv is re-parsed (a quote in the path changes it)
    esac ;;
esac
rules="$(RUN_IN_LINUX_DRY=$dry MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' node "$HERE_N/lib/mount-rules.js" "$HERE_N" "$repo" "$out" "${mounts[@]+"${mounts[@]}"}")"; hrc=$?
if [ $hrc -ne 0 ]; then
  [ $hrc = 2 ] && [ -z "$rules" ] && exit 2
  echo "run-in-linux: the mount-rules helper failed (exit $hrc); fail closed, nothing was run" >&2; exit 3
fi
badrules() { echo "run-in-linux: the mount-rules helper gave a malformed answer ($1); fail closed, nothing was run" >&2; exit 3; }
rlines=(); while IFS= read -r line; do rlines+=("$line"); done <<<"$rules" # not mapfile: macOS's bash 3.2 has none
[ "${#rlines[@]}" -ge 8 ] || badrules "too short"
[ "${rlines[0]}" = "RIL1" ] || badrules "no RIL1 header"
[ "${rlines[$((${#rlines[@]}-1))]}" = "END" ] || badrules "no END trailer"
repo=""; out=""; gitcommon=""; gitsha=""; image=""; HERE_D=""; mountargs=(); lists=(); nmount=0
seen=" "
for ((i=1; i<${#rlines[@]}-1; i++)); do
  line="${rlines[$i]}"
  [[ "$line" =~ ^([a-z]+)=(.*)$ ]] || badrules "bad line"
  k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"
  if [ "$k" = mount ]; then
    case "$v" in *$'	'*$'	'*) badrules "bad mount" ;; *$'	'*) ;; *) badrules "bad mount" ;; esac
    md="${v%%$'	'*}"; mn="${v#*$'	'}"
    [ -n "$md" ] || badrules "empty mount dir"
    hascntrl "$md" && badrules "control character"
    [ -n "$mn" ] || badrules "empty mount name"
    [[ "$mn" =~ ^[A-Za-z0-9_.-]+$ ]] || badrules "bad mount name"
    mountargs+=(-v "$md:/mnt/$mn:ro"); lists+=("mnt/$mn=$md"); nmount=$((nmount+1))
    continue
  fi
  hascntrl "$v" && badrules "control character"
  case "$seen" in *" $k "*) badrules "repeated key $k" ;; esac
  seen="$seen$k "
  case "$k" in
    image) [ -z "$v" ] || [[ "$v" =~ ^[0-9a-f]{12}$ ]] || badrules "bad image"; image="fleet-checks-linux:$v" ;;
    here) HERE_D="$v" ;;
    repo) repo="$v" ;;
    out) out="$v" ;;
    gitcommon) gitcommon="$v" ;;
    gitsha) gitsha="$v" ;;
    *) badrules "unknown key $k" ;;
  esac
done
for k in image here repo out gitcommon gitsha; do case "$seen" in *" $k "*) ;; *) badrules "missing key $k" ;; esac; done
[ -n "$HERE_D" ] && [ -n "$repo" ] && [ -n "$out" ] || badrules "empty path"
[ "$nmount" = "${#mounts[@]}" ] || badrules "mount count"
gitmount=()
[ -n "$gitcommon" ] && { gitmount=(-v "$gitcommon:/gitcommon:ro"); lists+=("gitcommon=$gitcommon"); }


# Runs in the container as root, in a throwaway filesystem; only /out is writable from the host.
# Before the check, every mounted folder is compared with the list the host wrote to /out (lib/mount-manifest.js): an engine that does not
# share a host folder mounts an empty one without an error, and a check that sees no files passes.
# A failing setup step ends the container with exit 3 and a "setup failed" line: not run, never the check's own result.
IN_CONTAINER='sf() { echo "run-in-linux: setup failed in the container ($1); the check did not run" >&2; exit 3; }
share="the Docker engine must share that folder of the host (Docker Desktop: Settings, Resources, File sharing)"
[ -f /checks/lib/mount-manifest.js ] || sf "the checks folder is empty or incomplete here; $share"
[ -n "${RL_MANIFEST:-}" ] && [ -f "/out/$RL_MANIFEST" ] || sf "the output folder (--out) did not arrive here; $share, or pass an --out folder that is shared"
cp -a /src /work || sf "copying the repo into /work"
# The verifier itself came through a mount: cut short, it can exit 0 without comparing. Only its last line is proof.
proof="$(env -u NODE_OPTIONS node /checks/lib/mount-manifest.js verify "/out/$RL_MANIFEST" repo=/work checks=/checks gitcommon=/gitcommon mnt=/mnt)"
[ "$proof" = "verified $RL_MANIFEST" ] || sf "the files in the container are not the files on the host; $share. If a folder was changing meanwhile, run it again"
rm -f "/out/$RL_MANIFEST"; find /work -name "$RL_MANIFEST" -delete # the check must not see the list, also with --out inside the repo
if [ -n "${RL_GITSHA:-}" ]; then
  { rm -f /work/.git && cp -a /gitcommon /work/.git \
    && git -C /work config core.bare false \
    && git -C /work update-ref --no-deref HEAD "$RL_GITSHA" \
    && git -C /work reset -q --mixed "$RL_GITSHA"; } || sf "preparing the worktree git dir"
fi
cd /work || sf "cd /work"
if [ -n "${RL_PRE:-}" ]; then sh -c "$RL_PRE" >&2 || sf "--pre exited non-zero"; fi
exec "$@"'

netmode=none; [ $network = 1 ] && netmode=bridge
# buildcmd <list file name>: the docker command, in cmd. RL_* come after --env, so --env cannot replace them.
buildcmd() {
  cmd=("$DOCKER" run --rm --platform linux/amd64 --network "$netmode"
    -v "$repo:/src:ro" -v "$HERE_D:/checks:ro" -v "$out:/out"
    "${gitmount[@]+"${gitmount[@]}"}" "${mountargs[@]+"${mountargs[@]}"}")
  for e in "${envs[@]+"${envs[@]}"}"; do cmd+=(-e "$e"); done
  cmd+=(-e "RL_PRE=$pre" -e "RL_GITSHA=$gitsha" -e "RL_MANIFEST=$1")
  cmd+=("$image" bash -c "$IN_CONTAINER" _ "$runner" "/checks/$check")
}

if [ $dry = 1 ]; then buildcmd DRYRUN; printf '%q ' "${cmd[@]}" "$@"; echo; exit 0; fi

if ! command -v "$DOCKER" >/dev/null 2>&1; then
  echo "run-in-linux: Docker is not available ('$DOCKER' not found). Install and start Docker Desktop (or Docker Engine), then rerun. Nothing was run: record the check as not run, never as passed." >&2
  exit 3
fi
if ! "$DOCKER" info >/dev/null 2>&1; then
  echo "run-in-linux: the Docker daemon is not reachable. Start Docker Desktop, then rerun. Nothing was run: record the check as not run, never as passed." >&2
  exit 3
fi
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
if ! "$DOCKER" image inspect "$image" >/dev/null 2>&1; then
  echo "run-in-linux: building $image (once; needs network)" >&2
  "$DOCKER" build --platform linux/amd64 -q -t "$image" "$HERE_D/linux" >&2 || { echo "run-in-linux: image build failed" >&2; exit 3; }
fi
manifest="$(node "$HERE_D/lib/mount-manifest.js" write "$out" "repo=$repo" "checks=$HERE_D" "${lists[@]+"${lists[@]}"}")" && [ -n "$manifest" ] || {
  echo "run-in-linux: could not list the files to check; nothing was run, never a pass" >&2; exit 3; }
trap 'rm -f "$out/$manifest"' EXIT
buildcmd "$manifest"
"${cmd[@]}" "$@"; rc=$?
# Only 0 pass, 1 fail, 2 usage and 3 not run are the check's own answers. Anything else is docker's own failure
# (125 daemon or mount error, 126/127 cannot invoke) or a killed process (137, 139, ...): not run, never a pass.
case $rc in
  0|1|2|3) exit $rc ;;
  *) echo "run-in-linux: setup failed or the container did not finish (docker exit $rc: 125 daemon/mount error, 126/127 cannot invoke, 137 killed); not run, never a pass." >&2; exit 3 ;;
esac
