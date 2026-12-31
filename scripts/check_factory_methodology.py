#!/usr/bin/env python3
"""Check that a factory pull request follows this repository's OpenSpec workflow.

The cluster's OpenHands software factory opens pull requests from branches named
``factory/issue-<number>``. Those pull requests must carry OpenSpec evidence, not
just code. CI runs this check as the ``factory-methodology`` job, and the durable
``software-factory-maintenance`` capability records the same rule.

Inputs come from the environment, which the workflow passes through ``env:`` so
no GitHub expression lands in a ``run:`` line:

  BASE_SHA  pull request base commit (defaults to origin/main, then HEAD~1)
  HEAD_SHA  pull request head commit (defaults to HEAD)
  HEAD_REF  pull request head branch (defaults to the current branch when unset)
  PR_BODY   pull request body; when absent or blank the body check is skipped

Exact rule
----------

1. A HEAD_REF that does not start with ``factory/`` is not a factory pull
   request. The script prints a skip line and exits 0. Ordinary pull requests
   pass this check; the separate ``openspec`` job still validates any OpenSpec
   change they carry.
2. A factory head ref must match ``^factory/issue-\\d+$``. Any other branch name
   fails.
3. The diff between BASE_SHA and HEAD_SHA must change at least one path under
   ``openspec/``. The script runs ``git diff BASE...HEAD`` (merge base) and falls
   back to a two-dot diff when no merge base exists, such as in a shallow clone.
4. The pull request must add or modify a change artifact: a file under
   ``openspec/changes/<slug>/`` (not under ``archive``) or under
   ``openspec/changes/archive/<slug>/``. Deleted paths do not count, so moving a
   change into the archive cannot satisfy the active-change side by itself.
5. The pull request must show OpenSpec evidence. Evidence means an active change
   artifact under ``openspec/changes/<slug>/``, or a durable spec change under
   ``openspec/specs/<capability>/``, or an archive artifact for a change that
   has no ``specs/`` files at HEAD (the change had no spec deltas, so no durable
   spec update exists). In addition, when the pull request archives a change
   that has spec deltas, it must include a durable spec change under
   ``openspec/specs/``. Combined with rule 4:

   - an active change alone passes;
   - an active change plus a durable spec change passes;
   - an archive plus a durable spec change passes;
   - an archive with no durable spec change fails, unless every archived change
     touched in the pull request has no spec deltas;
   - a durable spec change with no change or archive artifact fails rule 4;
   - archiving a change with spec deltas while another active change also exists
     still requires the durable spec update.
6. When PR_BODY is present in the environment, it must mention ``OpenSpec``
   (any case) or one of the change slugs the pull request touches: an active
   slug, or an archived directory name with or without its ``YYYY-MM-DD-`` date
   prefix. An empty PR_BODY (a pull request opened with no body) fails. A local
   run that leaves PR_BODY unset skips this condition.

The script collects every missing condition, prints each one and exits 1. A
green run prints the branch, the OpenSpec paths it found and the body match, so
a reader can re-derive the verdict from the evidence.

``--self-test`` builds throwaway git repositories under a temporary directory
and runs this script end to end on each scenario: non-factory skip, factory
pass with an active change, missing OpenSpec paths, bad branch name, archived
change with and without a durable spec update, archived change with no spec
deltas, durable spec only, and the PR body conditions (absent, empty, missing
the OpenSpec mention and matching the change slug). It prints one line per
scenario and exits 0 only when every scenario matches its expected result.

The script uses the Python standard library only, so the check runs on a plain
CI runner without ``npm ci``.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

EXIT_OK = 0
EXIT_FAIL = 1

FACTORY_PREFIX = "factory/"
FACTORY_BRANCH_RE = re.compile(r"factory/issue-\d+")
ARCHIVE_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-")


class GitError(RuntimeError):
    """Raised when git cannot report the pull-request diff."""


def run_git(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=False,
    )


def diff_names(
    repo: Path,
    base: str,
    head: str,
    diff_filter: str | None = None,
) -> list[str]:
    """Return changed paths for base...head, falling back to base..head."""
    common = ["diff", "--no-renames", "--name-only"]
    if diff_filter:
        common.append(f"--diff-filter={diff_filter}")
    three_dot = run_git([*common, f"{base}...{head}"], repo)
    if three_dot.returncode == 0:
        return [line for line in three_dot.stdout.splitlines() if line]
    two_dot = run_git([*common, base, head], repo)
    if two_dot.returncode == 0:
        return [line for line in two_dot.stdout.splitlines() if line]
    detail = (three_dot.stderr or two_dot.stderr or "git diff failed").strip()
    raise GitError(
        f"cannot diff {base!r}...{head!r}: {detail}. "
        "Fetch full history (fetch-depth: 0) and pass BASE_SHA and HEAD_SHA."
    )


def current_head_ref(repo: Path) -> str:
    """Read HEAD_REF from the environment, or the checked-out branch when unset."""
    env_ref = os.environ.get("HEAD_REF")
    if env_ref is not None:
        return env_ref.strip()
    proc = run_git(["rev-parse", "--abbrev-ref", "HEAD"], repo)
    if proc.returncode != 0:
        return ""
    ref = proc.stdout.strip()
    return "" if ref == "HEAD" else ref


def resolve_base(repo: Path) -> str:
    """Pick the base commit: BASE_SHA, origin/main, then HEAD~1."""
    base = os.environ.get("BASE_SHA", "").strip()
    if base:
        return base
    for candidate in ("origin/main", "HEAD~1"):
        probe = run_git(["rev-parse", "--verify", "--quiet", candidate], repo)
        if probe.returncode == 0:
            return candidate
    raise GitError("BASE_SHA is unset and neither origin/main nor HEAD~1 resolves")


def is_gitkeep(path: str) -> bool:
    return path.rsplit("/", 1)[-1] == ".gitkeep"


def classify(paths: list[str], present_paths: list[str]) -> dict[str, list[str]]:
    """Split changed paths into the OpenSpec artifacts the rule names."""
    all_openspec = [
        path for path in paths if path == "openspec" or path.startswith("openspec/")
    ]
    active_artifacts: list[str] = []
    archive_artifacts: list[str] = []
    spec_changes: list[str] = []
    for path in present_paths:
        if is_gitkeep(path):
            continue
        parts = path.split("/")
        if len(parts) >= 4 and parts[0] == "openspec" and parts[1] == "changes":
            if parts[2] == "archive":
                if len(parts) >= 5:
                    archive_artifacts.append(path)
            else:
                active_artifacts.append(path)
        elif len(parts) >= 4 and parts[0] == "openspec" and parts[1] == "specs":
            spec_changes.append(path)
    return {
        "all_openspec": all_openspec,
        "active_artifacts": active_artifacts,
        "archive_artifacts": archive_artifacts,
        "spec_changes": spec_changes,
        "active_slugs": sorted({path.split("/")[2] for path in active_artifacts}),
        "archive_dirs": sorted({path.split("/")[3] for path in archive_artifacts}),
    }


def archived_change_has_spec_deltas(repo: Path, archive_dir: str) -> bool:
    """True when the archived change carries spec files; fail closed if unseen."""
    archived_root = repo / "openspec" / "changes" / "archive" / archive_dir
    if not archived_root.is_dir():
        return True
    specs_root = archived_root / "specs"
    if not specs_root.is_dir():
        return False
    return any(path.is_file() and path.suffix == ".md" for path in specs_root.rglob("*.md"))


def check(repo: Path) -> int:
    head_ref = current_head_ref(repo)
    if not head_ref.startswith(FACTORY_PREFIX):
        label = head_ref or "detached HEAD"
        print(
            "factory-methodology: SKIP "
            f"(head ref '{label}' does not start with 'factory/'; "
            "the check applies to factory pull requests only)"
        )
        return EXIT_OK

    findings: list[str] = []
    if not FACTORY_BRANCH_RE.fullmatch(head_ref):
        findings.append(
            f"branch '{head_ref}' does not match factory/issue-<number>; "
            "name a factory branch factory/issue-<number>"
        )

    try:
        base = resolve_base(repo)
        head = os.environ.get("HEAD_SHA", "").strip() or "HEAD"
        changed = diff_names(repo, base, head)
        present = diff_names(repo, base, head, "AMT")
    except GitError as exc:
        print("factory-methodology: FAIL")
        for finding in findings:
            print(f" - {finding}")
        print(f" - {exc}")
        return EXIT_FAIL

    evidence = classify(changed, present)
    openspec_any = evidence["all_openspec"]
    active_slugs = evidence["active_slugs"]
    archive_dirs = evidence["archive_dirs"]
    active_artifacts = evidence["active_artifacts"]
    archive_artifacts = evidence["archive_artifacts"]
    spec_changes = evidence["spec_changes"]

    if not openspec_any:
        findings.append(
            "no changed path under openspec/; a factory pull request must add or "
            "update an OpenSpec change under openspec/changes/<slug>/ and its "
            "durable spec delta under openspec/specs/<capability>/"
        )

    if not active_artifacts and not archive_artifacts:
        findings.append(
            "no OpenSpec change artifact added or modified under "
            "openspec/changes/<slug>/ or openspec/changes/archive/<slug>/; "
            "deleted paths and durable spec edits alone do not satisfy the check"
        )

    archived_with_deltas = [
        directory
        for directory in archive_dirs
        if archived_change_has_spec_deltas(repo, directory)
    ]
    has_active = bool(active_artifacts)
    has_spec = bool(spec_changes)
    archive_without_deltas = bool(archive_artifacts) and not archived_with_deltas
    evidence_ok = has_active or has_spec or archive_without_deltas

    if archived_with_deltas and not has_spec:
        evidence_ok = False
        findings.append(
            "archive mode: the pull request archives "
            + ", ".join(archived_with_deltas)
            + " with spec deltas but changes no durable spec under "
            "openspec/specs/<capability>/; run `npx openspec archive <slug> --yes` "
            "so the durable spec updates with the archive"
        )

    if not evidence_ok and not (archived_with_deltas and not has_spec):
        if archive_dirs:
            findings.append(
                "no active OpenSpec change and no durable spec change; an archived "
                "change with spec deltas requires an added or modified file under "
                "openspec/specs/<capability>/"
            )
        else:
            findings.append(
                "no active OpenSpec change under openspec/changes/<slug>/ and no "
                "durable spec change under openspec/specs/<capability>/; a factory "
                "pull request must carry one of them"
            )

    pr_body = os.environ.get("PR_BODY")
    if pr_body is None:
        body_note = "PR_BODY not provided; body mention check skipped"
    elif not pr_body.strip():
        findings.append(
            "PR_BODY is empty; name the OpenSpec change (or 'OpenSpec') in the "
            "pull request body"
        )
        body_note = ""
    else:
        names = {"openspec", *active_slugs}
        for directory in archive_dirs:
            names.add(directory)
            stripped = ARCHIVE_DATE_RE.sub("", directory)
            if stripped:
                names.add(stripped)
        lower_body = pr_body.lower()
        matched = sorted(name for name in names if name and name in lower_body)
        if matched:
            body_note = f"PR_BODY mentions '{matched[0]}'"
        else:
            slug_list = ", ".join(
                sorted(name for name in names if name != "openspec")
            ) or "none"
            findings.append(
                "PR_BODY does not mention OpenSpec or a change slug touched by this "
                f"pull request ({slug_list}); name the OpenSpec change in the pull "
                "request body"
            )
            body_note = ""

    if findings:
        print("factory-methodology: FAIL")
        for finding in findings:
            print(f" - {finding}")
        print(
            "Factory pull requests follow the OpenSpec workflow described in "
            "AGENTS.md."
        )
        return EXIT_FAIL

    if active_slugs:
        focus = "active change: " + ", ".join(active_slugs)
    elif archive_dirs:
        focus = "archived change: " + ", ".join(archive_dirs)
    else:
        focus = "durable spec update"
    print(
        f"factory-methodology: PASS branch {head_ref}, "
        f"{len(openspec_any)} changed openspec path(s), {focus}, "
        f"durable spec changes: {len(spec_changes)}, {body_note}"
    )
    return EXIT_OK


# --------------------------------------------------------------------------
# Self-test: build throwaway git repos and run this script on each scenario.
# --------------------------------------------------------------------------


def _write(root: Path, relative: str, text: str) -> None:
    target = root / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def _git(repo: Path, args: list[str], env: dict[str, str]) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout.strip()


def _base_env() -> dict[str, str]:
    env = os.environ.copy()
    for key in ("BASE_SHA", "HEAD_SHA", "HEAD_REF", "PR_BODY"):
        env.pop(key, None)
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    return env


def _init_repo(repo: Path, env: dict[str, str]) -> str:
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, ["init", "-q", "-b", "main"], env)
    _git(repo, ["config", "user.name", "Factory Methodology Self-Test"], env)
    _git(repo, ["config", "user.email", "factory-selftest@example.invalid"], env)
    _write(
        repo,
        "openspec/specs/base-capability/spec.md",
        "# base-capability Specification\n\n## Purpose\n\nA baseline capability for the self-test.\n\n"
        "## Requirements\n\n### Requirement: Baseline stays present\n\nThe provider SHALL keep the baseline.\n\n"
        "#### Scenario: Baseline read\n\n- **WHEN** the self-test reads the baseline\n- **THEN** the baseline exists\n",
    )
    _write(repo, "openspec/changes/archive/.gitkeep", "")
    _write(
        repo,
        "openspec/changes/old-change/proposal.md",
        "# Proposal\n\n## Why\n\nOld change waiting to archive for the self-test.\n\n"
        "## What Changes\n\n- Adds old-capability.\n",
    )
    _write(repo, "openspec/changes/old-change/tasks.md", "# Tasks\n\n- [x] 1.1 Done.\n")
    _write(
        repo,
        "openspec/changes/old-change/specs/old-capability/spec.md",
        "# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Old capability exists\n\n"
        "The provider SHALL offer the old capability.\n\n#### Scenario: Old capability\n\n"
        "- **WHEN** a caller asks for the old capability\n- **THEN** the provider offers it\n",
    )
    _write(
        repo,
        "openspec/changes/no-delta-change/proposal.md",
        "# Proposal\n\n## Why\n\nA docs-only change with no spec deltas.\n\n"
        "## What Changes\n\n- Updates prose only.\n",
    )
    _write(repo, "openspec/changes/no-delta-change/tasks.md", "# Tasks\n\n- [x] 1.1 Done.\n")
    _write(repo, "README.md", "# Self-test repository\n")
    _git(repo, ["add", "-A"], env)
    _git(repo, ["commit", "-q", "-m", "baseline"], env)
    return _git(repo, ["rev-parse", "HEAD"], env)


def _add_active_change(repo: Path, slug: str) -> None:
    _write(
        repo,
        f"openspec/changes/{slug}/proposal.md",
        f"# Proposal\n\n## Why\n\nAdds {slug} for the self-test.\n\n"
        "## What Changes\n\n- Adds the capability.\n",
    )
    _write(repo, f"openspec/changes/{slug}/design.md", "# Design\n\nSmall change.\n")
    _write(repo, f"openspec/changes/{slug}/tasks.md", "# Tasks\n\n- [x] 1.1 Done.\n")
    _write(
        repo,
        f"openspec/changes/{slug}/specs/{slug}/spec.md",
        "# Spec Delta\n\n## ADDED Requirements\n\n"
        f"### Requirement: {slug} exists\n\nThe provider SHALL provide {slug}.\n\n"
        f"#### Scenario: {slug} runs\n\n- **WHEN** the test asks for {slug}\n"
        "- **THEN** the provider answers\n",
    )


def _archive_change(repo: Path, slug: str, date: str = "2026-12-31") -> str:
    source = repo / "openspec" / "changes" / slug
    target = repo / "openspec" / "changes" / "archive" / f"{date}-{slug}"
    shutil.move(str(source), str(target))
    return f"{date}-{slug}"


SCENARIOS = [
    {
        "name": "non-factory branch skips",
        "branch": "feature/readme",
        "head_ref": "feature/readme",
        "build": lambda repo: _write(repo, "README.md", "# Self-test repository\n\nMore docs.\n"),
        "pr_body": "Docs update.",
        "expect_exit": 0,
        "expect": ["SKIP"],
    },
    {
        "name": "factory active change passes",
        "branch": "factory/issue-101",
        "head_ref": "factory/issue-101",
        "build": lambda repo: _add_active_change(repo, "add-widget"),
        "pr_body": "Adds the `add-widget` OpenSpec change. Closes #101.",
        "expect_exit": 0,
        "expect": ["PASS", "active change: add-widget"],
    },
    {
        "name": "factory with no OpenSpec paths fails",
        "branch": "factory/issue-102",
        "head_ref": "factory/issue-102",
        "build": lambda repo: _write(repo, "README.md", "# Self-test repository\n\nMore docs.\n"),
        "pr_body": "Docs update. Closes #102.",
        "expect_exit": 1,
        "expect": ["FAIL", "no changed path under openspec/"],
    },
    {
        "name": "factory with a bad branch name fails",
        "branch": "factory/widget",
        "head_ref": "factory/widget",
        "build": lambda repo: _add_active_change(repo, "add-widget"),
        "pr_body": "OpenSpec change add-widget.",
        "expect_exit": 1,
        "expect": ["FAIL", "does not match factory/issue-<number>"],
    },
    {
        "name": "factory active change without PR_BODY passes",
        "branch": "factory/issue-103",
        "head_ref": "factory/issue-103",
        "build": lambda repo: _add_active_change(repo, "add-gadget"),
        "pr_body": None,
        "expect_exit": 0,
        "expect": ["PASS", "PR_BODY not provided"],
    },
    {
        "name": "factory empty PR_BODY fails",
        "branch": "factory/issue-112",
        "head_ref": "factory/issue-112",
        "build": lambda repo: _add_active_change(repo, "add-gizmo"),
        "pr_body": "",
        "expect_exit": 1,
        "expect": ["FAIL", "PR_BODY is empty"],
    },
    {
        "name": "factory PR_BODY missing OpenSpec mention fails",
        "branch": "factory/issue-104",
        "head_ref": "factory/issue-104",
        "build": lambda repo: _add_active_change(repo, "add-gadget"),
        "pr_body": "Fixes the gadget. Closes #104.",
        "expect_exit": 1,
        "expect": ["FAIL", "PR_BODY does not mention OpenSpec"],
    },
    {
        "name": "factory archive with durable spec passes",
        "branch": "factory/issue-105",
        "head_ref": "factory/issue-105",
        "build": lambda repo: (
            _archive_change(repo, "old-change"),
            _write(
                repo,
                "openspec/specs/old-capability/spec.md",
                "# old-capability Specification\n\n## Purpose\n\nOld capability.\n\n"
                "## Requirements\n\n### Requirement: Old capability exists\n\n"
                "The provider SHALL offer the old capability.\n\n"
                "#### Scenario: Old capability\n\n- **WHEN** a caller asks\n"
                "- **THEN** the provider offers it\n",
            ),
        ),
        "pr_body": "Archives old-change and updates the durable OpenSpec spec.",
        "expect_exit": 0,
        "expect": ["PASS", "archived change: 2026-12-31-old-change"],
    },
    {
        "name": "factory archive without durable spec fails",
        "branch": "factory/issue-106",
        "head_ref": "factory/issue-106",
        "build": lambda repo: _archive_change(repo, "old-change"),
        "pr_body": "Archives old-change under OpenSpec.",
        "expect_exit": 1,
        "expect": ["FAIL", "archive mode", "no durable spec"],
    },
    {
        "name": "factory archive with no spec deltas passes",
        "branch": "factory/issue-107",
        "head_ref": "factory/issue-107",
        "build": lambda repo: _archive_change(repo, "no-delta-change"),
        "pr_body": "Archives no-delta-change under OpenSpec.",
        "expect_exit": 0,
        "expect": ["PASS", "archived change: 2026-12-31-no-delta-change"],
    },
    {
        "name": "factory archive with deltas plus active change still needs durable spec",
        "branch": "factory/issue-108",
        "head_ref": "factory/issue-108",
        "build": lambda repo: (
            _archive_change(repo, "old-change"),
            _add_active_change(repo, "add-side-quest"),
        ),
        "pr_body": "OpenSpec: archive old-change and add add-side-quest.",
        "expect_exit": 1,
        "expect": ["FAIL", "archive mode"],
    },
    {
        "name": "factory durable spec only fails",
        "branch": "factory/issue-109",
        "head_ref": "factory/issue-109",
        "build": lambda repo: _write(
            repo,
            "openspec/specs/base-capability/spec.md",
            "# base-capability Specification\n\n## Purpose\n\nChanged baseline.\n\n"
            "## Requirements\n\n### Requirement: Baseline stays present\n\n"
            "The provider SHALL keep the baseline.\n\n"
            "#### Scenario: Baseline read\n\n- **WHEN** read\n- **THEN** it exists\n",
        ),
        "pr_body": "OpenSpec durable spec update.",
        "expect_exit": 1,
        "expect": ["FAIL", "no OpenSpec change artifact"],
    },
    {
        "name": "factory active change plus durable spec passes",
        "branch": "factory/issue-110",
        "head_ref": "factory/issue-110",
        "build": lambda repo: (
            _add_active_change(repo, "add-widget"),
            _write(
                repo,
                "openspec/specs/base-capability/spec.md",
                "# base-capability Specification\n\n## Purpose\n\nChanged baseline.\n\n"
                "## Requirements\n\n### Requirement: Baseline stays present\n\n"
                "The provider SHALL keep the baseline.\n\n"
                "#### Scenario: Baseline read\n\n- **WHEN** read\n- **THEN** it exists\n",
            ),
        ),
        "pr_body": "OpenSpec: add-widget updates the durable spec too.",
        "expect_exit": 0,
        "expect": ["PASS", "active change: add-widget"],
    },
    {
        "name": "factory deletion-only OpenSpec change fails",
        "branch": "factory/issue-111",
        "head_ref": "factory/issue-111",
        "build": lambda repo: shutil.rmtree(repo / "openspec" / "changes" / "old-change"),
        "pr_body": "Deletes old-change under OpenSpec.",
        "expect_exit": 1,
        "expect": ["FAIL", "no OpenSpec change artifact", "no active OpenSpec change"],
    },
]


def self_test() -> int:
    script = str(Path(__file__).resolve())
    failures = 0
    with tempfile.TemporaryDirectory(prefix="factory-methodology-selftest-") as tmp:
        for scenario in SCENARIOS:
            name = scenario["name"]
            repo = Path(tmp) / scenario["branch"].replace("/", "_")
            setup_env = _base_env()
            try:
                base = _init_repo(repo, setup_env)
                _git(repo, ["checkout", "-q", "-b", scenario["branch"], "main"], setup_env)
                scenario["build"](repo)
                _git(repo, ["add", "-A"], setup_env)
                _git(repo, ["commit", "-q", "-m", name], setup_env)
                head = _git(repo, ["rev-parse", "HEAD"], setup_env)
            except Exception as exc:  # setup failures must show as scenario failures
                print(f"FAIL {name}: setup error: {exc}")
                failures += 1
                continue

            run_env = _base_env()
            run_env["BASE_SHA"] = base
            run_env["HEAD_SHA"] = head
            run_env["HEAD_REF"] = scenario["head_ref"]
            if scenario["pr_body"] is not None:
                run_env["PR_BODY"] = scenario["pr_body"]
            proc = subprocess.run(
                [sys.executable, script],
                cwd=str(repo),
                env=run_env,
                capture_output=True,
                text=True,
                check=False,
            )
            output = (proc.stdout + proc.stderr).strip()
            expected_exit = scenario["expect_exit"]
            missing = [
                needle
                for needle in scenario["expect"]
                if needle.lower() not in output.lower()
            ]
            if proc.returncode == expected_exit and not missing:
                print(f"ok   {name} (exit {proc.returncode})")
            else:
                failures += 1
                print(
                    f"FAIL {name}: expected exit {expected_exit}, got {proc.returncode}"
                    + (f"; missing text: {missing}" if missing else "")
                )
                print("     output: " + output.replace("\n", "\n     "))
    total = len(SCENARIOS)
    print(f"self-test: {total - failures}/{total} scenarios passed")
    return EXIT_OK if failures == 0 else EXIT_FAIL


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Require OpenSpec evidence on factory pull requests "
            "(factory/issue-<number> branches)."
        )
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="run every scenario in a throwaway git repository and exit",
    )
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    return check(Path.cwd())


if __name__ == "__main__":
    sys.exit(main())
