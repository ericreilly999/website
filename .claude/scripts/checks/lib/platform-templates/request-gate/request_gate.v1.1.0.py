#!/usr/bin/env python3
"""request_gate.py: the script behind the `request-gate` and `request-cleanup` composite actions.

`tools/request-gate` v1.0.0. Spec: pl1-fleet-agent-access 1.26.1, section 12.74 (FA-FR-134, FA-FR-135, FA-NFR-27);
ADR-0011. Python 3.10+, standard library only, run as `python3 -I request_gate.py gate|cleanup`.

  gate     the eight ordered checks of 12.74.2 on the pushed `run/<workflow>/<env>/<sha>` branch; on success writes
           `workflow`, `env` and `sha` to GITHUB_OUTPUT. No network I/O; git is the only process it runs.
  cleanup  deletes the run's own request branch through `gh api` REST while it still points at GITHUB_SHA (12.74.3).
           Runs no git command. Fails closed (T-4628): only a 404 on the lookup is `gone`; any other lookup error or a failed
           delete exits 1 (a delete answered 404, or 422 `Reference does not exist`, is success).

Inputs reach `gate` only through INPUT_WORKFLOW, INPUT_ENVIRONMENTS, INPUT_AUTHORIZED_ACTORS and INPUT_GIT_DIR, and the
run context only through the runner's GITHUB_* variables. Every value printed has passed its pattern, so no output line
can form a workflow command (FA-NFR-27); a refused input is named, never quoted.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys

# The same options release_gate.py puts before every git subcommand (FA-FR-78).
GIT_SAFE = ("-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null")

WORKFLOW_RE = r"[a-z0-9][a-z0-9-]{0,62}"
ENV_RE = r"[a-z][a-z0-9-]{0,31}"
SHA_RE = r"[0-9a-f]{40}"
BRANCH_RE = re.compile(rf"refs/heads/run/({WORKFLOW_RE})/({ENV_RE})/({SHA_RE})")
WORKFLOW_FULL = re.compile(WORKFLOW_RE)
ENV_FULL = re.compile(ENV_RE)
# GitHub logins (and `name[bot]` apps). 12.74.2 gives the count, not the pattern; no character here can form a
# workflow command or break a line.
ACTOR_FULL = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?")
REPOSITORY_FULL = re.compile(r"[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}")
WS_SPLIT = re.compile(r"[ \t\n]+")
USAGE = "usage: request_gate.py gate|cleanup"


class Refusal(Exception):
    def __init__(self, code, detail):
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


def split_list(raw, pattern, limit):
    items = [i for i in WS_SPLIT.split(raw.strip(" \t\n")) if i]
    if not 1 <= len(items) <= limit or not all(pattern.fullmatch(i) for i in items):
        return None
    return items


def check_inputs(env):
    """Check 1. Returns (workflow, environments, actors, git_dir)."""
    workflow = env.get("INPUT_WORKFLOW", "")
    if not WORKFLOW_FULL.fullmatch(workflow):
        raise Refusal("bad-input", "workflow")
    environments = split_list(env.get("INPUT_ENVIRONMENTS", ""), ENV_FULL, 8)
    if environments is None:
        raise Refusal("bad-input", "environments")
    actors = split_list(env.get("INPUT_AUTHORIZED_ACTORS", ""), ACTOR_FULL, 32)
    if actors is None:
        raise Refusal("bad-input", "authorized-actors")
    git_dir = env.get("INPUT_GIT_DIR", "")
    if not git_dir or not os.path.isdir(git_dir):
        raise Refusal("bad-input", "git-dir")
    return workflow, environments, actors, git_dir


def check_event(env):
    """Check 2. Fail closed on anything but a readable push payload with a boolean `deleted`."""
    if env.get("GITHUB_EVENT_NAME", "") != "push":
        raise Refusal("bad-event", "the event is not push")
    path = env.get("GITHUB_EVENT_PATH", "")
    if not path:
        raise Refusal("bad-event", "the event payload is unreadable")
    try:
        with open(path, encoding="utf-8") as f:
            payload = json.load(f)
    except (OSError, ValueError):
        raise Refusal("bad-event", "the event payload is unreadable") from None
    if not isinstance(payload, dict) or not isinstance(payload.get("deleted"), bool):
        raise Refusal("bad-event", "the event payload has no boolean deleted")
    if payload["deleted"]:
        raise Refusal("deleted-ref", "the push deleted the branch")


def workflow_ref_ok(env, workflow, git_ref):
    repository = env.get("GITHUB_REPOSITORY", "")
    expected = f"{repository}/.github/workflows/{workflow}.yml@{git_ref}"
    return repository != "" and env.get("GITHUB_WORKFLOW_REF", "") == expected


def git(git_dir, *args):
    """(returncode, stdout) of one git call in git_dir; a missing git is a failed call."""
    genv = dict(os.environ, GIT_TERMINAL_PROMPT="0", LC_ALL="C")
    try:
        proc = subprocess.run(["git", *GIT_SAFE, "-C", git_dir, *args], capture_output=True, text=True,
                              encoding="utf-8", errors="replace", env=genv)
    except OSError:
        return 127, ""
    return proc.returncode, proc.stdout


def gate(env):
    workflow_in, environments, actors, git_dir = check_inputs(env)          # 1
    check_event(env)                                                         # 2
    git_ref = env.get("GITHUB_REF", "")
    m = BRANCH_RE.fullmatch(git_ref)                                         # 3
    if not m:
        raise Refusal("bad-ref", "GITHUB_REF is not a request branch")
    workflow, target, sha = m.groups()
    if workflow != workflow_in or not workflow_ref_ok(env, workflow, git_ref):   # 4
        raise Refusal("workflow-mismatch", "the branch or GITHUB_WORKFLOW_REF does not name the workflow input")
    if target not in environments:                                           # 5
        raise Refusal("env-not-allowed", f"{target} is not in environments")
    for who in ("GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR"):                  # 6
        if env.get(who, "") not in actors:
            raise Refusal("actor", f"{who} is not in authorized-actors")
    branch = f"run/{workflow}/{target}/{sha}"                                # 7
    rc, out = git(git_dir, "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}")
    if env.get("GITHUB_SHA", "") != sha or rc != 0 or out.strip() != sha:
        raise Refusal("not-tip", "the branch tip is not the pushed commit")
    rc, _ = git(git_dir, "merge-base", "--is-ancestor", sha, "refs/remotes/origin/main")   # 8
    if rc != 0:
        raise Refusal("not-on-main", "the commit is not an ancestor of origin/main")
    try:
        with open(env.get("GITHUB_OUTPUT", ""), "a", encoding="utf-8", newline="\n") as f:
            f.write(f"workflow={workflow}\nenv={target}\nsha={sha}\n")
    except OSError:
        raise Refusal("bad-input", "GITHUB_OUTPUT") from None
    print(f"request-gate: ok: {workflow} {target} {sha}")


def printable(text):
    """A refused ref, made safe to print: one line, no control or non-ASCII characters, bounded."""
    return re.sub(r"[^A-Za-z0-9._/@:+=-]", "?", text)[:200]


def run_gh(*args):
    """(returncode, stdout, stderr) of one `gh api` call; None when gh is not installed."""
    try:
        proc = subprocess.run(["gh", "api", *args], capture_output=True, text=True, encoding="utf-8",
                              errors="replace")
    except OSError:
        return None
    return proc.returncode, proc.stdout, proc.stderr


def is_http(stderr, status):
    """True when gh's stderr ends its message with `(HTTP <status>)`, as `gh api` prints on a failed call."""
    return re.search(rf"\(HTTP {status}\)\s*$", stderr or "") is not None


def cleanup(env):
    git_ref = env.get("GITHUB_REF", "")
    m = BRANCH_RE.fullmatch(git_ref)
    if not m or not workflow_ref_ok(env, m.group(1), git_ref):
        print(f"request-cleanup: bad-ref: {printable(git_ref)} is not a request branch; nothing deleted",
              file=sys.stderr)
        return 1
    repository = env.get("GITHUB_REPOSITORY", "")
    if not REPOSITORY_FULL.fullmatch(repository):
        print("request-cleanup: bad-input: GITHUB_REPOSITORY", file=sys.stderr)
        return 1
    branch = "run/{}/{}/{}".format(*m.groups())      # built from the parsed parts only
    got = run_gh(f"repos/{repository}/git/ref/heads/{branch}", "--jq", ".object.sha")
    if got is None:
        print("request-cleanup: bad-input: gh not found", file=sys.stderr)
        return 1
    if got[0] != 0:
        if is_http(got[2], 404):                      # only a 404 on the lookup means the branch is gone
            print(f"request-cleanup: gone: {branch}")
            return 0
        print(f"request-cleanup: lookup-failed: {branch}; not deleted", file=sys.stderr)
        return 1
    if got[1].strip() != env.get("GITHUB_SHA", ""):
        print(f"request-cleanup: moved: {branch}; not deleted")
        return 0
    deleted = run_gh("-X", "DELETE", f"repos/{repository}/git/refs/heads/{branch}")
    if deleted is not None and (deleted[0] == 0 or is_http(deleted[2], 404)
                                or (is_http(deleted[2], 422) and "Reference does not exist" in deleted[2])):
        print(f"request-cleanup: deleted: {branch}")
        return 0
    print(f"request-cleanup: not-deleted: {branch}")
    return 1                                          # T-4628: a failed delete fails the run


def main(argv):
    if len(argv) != 2 or argv[1] not in ("gate", "cleanup"):
        print(f"request-gate: bad-input: {USAGE}", file=sys.stderr)
        return 1
    if argv[1] == "cleanup":
        return cleanup(os.environ)
    try:
        gate(os.environ)
    except Refusal as r:
        print(f"request-gate: {r.code}: {r.detail}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
