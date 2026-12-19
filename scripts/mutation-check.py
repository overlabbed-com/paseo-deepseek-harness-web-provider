#!/usr/bin/env python3
"""Prove a check can actually fail: break the guard, require the test to notice.

A guard nobody has seen trip is decoration. This is the general form of the
hand-rolled "cp file /tmp/x, sed the guard out, run the test, cp back" idiom,
with the two hazards removed:

  * fail-closed matching -- <OLD> must occur in the file EXACTLY once, so a
    refactor that moves the code refuses instead of silently mutating nothing;
  * the worktree is never written -- the file is copied into a temp dir and
    mutated there, so a dirty shared worktree has nothing to restore.

Classification is by exit code only, never by scraping output: for
--expect kill a non-zero test exit is MUTANT-KILLED, exit 0 is
MUTANT-SURVIVED, and a signal-killed run (negative returncode, or the shell's
128+N) is MUTANT-NO-RUN -- a crash is not evidence the test noticed.

  mutation-check.py --file scripts/foo.py --substitute '<OLD>' '<NEW>' --test 'pytest -q'
  mutation-check.py --file scripts/foo.py --substitute '<OLD>' '<NEW>' --test 'pytest -q' --keep
  mutation-check.py --suite mutants.json --min-killed 3
  mutation-check.py --selftest

Suite JSON: a list of {"name", "file", "substitute": [[old, new], ...],
"test", "expect"}; a bare [old, new] pair is accepted for one substitution.
--test runs in a copy of the file's directory, so relative paths resolve.
An optional "tree" (relative to the file's directory) copies a larger root
instead -- how a mutant deep in a tree (server/internal/foo.ts) gets a test
command that needs the repo root (npx vitest run) to run at all. A copied
tree that has a package.json gets the real tree's node_modules linked in, so
a JS/TS suite does not reinstall per mutant.
Exit 0 only when every mutant behaved as expected AND at least --min-killed
were killed (default: all of them).
"""
from __future__ import annotations

import argparse
import json
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

TIMEOUT = 900

# How a test runner says "I could not run", as opposed to "a test failed". Both exit
# non-zero, so the exit code alone cannot tell them apart. pytest: exit 2 is a usage or
# collection error, 3 an internal error, 4 nothing collected, 5 nothing selected -- but
# pytest also exits 1 for an INTERNALERROR, so the output is the reliable signal.
# "N deselected" with nothing run is the quiet one: measured 2026-10-27, `-k` matching
# nothing exited 5 and read as KILLED.
BREAKAGE = re.compile(
    r"^INTERNALERROR"
    r"|^E\s+INTERNALERROR"
    r"|^ERROR collecting "
    r"|^\d+ errors? during collection"
    r"|^\d+ deselected"
    r"|^no tests ran"
    r"|^error: unrecognized arguments"
    r"|command not found"
    r"|No such file or directory",
    re.M)
# Exit codes that mean the runner could not run the suite at all (pytest semantics).
BREAKAGE_CODES = {2, 3, 4, 5}
# A crash is not the test noticing, and the shell hides the difference: a child killed by
# signal N reaches the parent as exit 128+N through `/bin/sh -c` (SIGKILL -> 137) and as a
# NEGATIVE returncode when it is exec'd directly. Measured 2026-10-28 in CI: the same
# SIGKILL selftest case returned -9 on macOS and 137 on Linux, and 137 read as
# MUTANT-KILLED -- a crash counted as a kill.
SIGNAL_EXIT_FLOOR = 128
SIGNAL_EXIT_CEILING = 128 + 64


def signal_name(number: int) -> str:
    try:
        return signal.Signals(number).name
    except ValueError:
        return f"signal {number}"


def build_mutant(source: str, substitutions) -> tuple[str | None, str]:
    """Apply every (old, new) or return (None, why) when one is not exactly-once."""
    for old, new in substitutions:
        if not old:
            return None, "empty --substitute OLD would match everywhere"
        count = source.count(old)
        if count != 1:
            return None, f"target text occurs {count} times, need exactly 1: {old!r}"
        source = source.replace(old, new)
    return source, ""


def judge(tree: Path, target: Path, test: str, expect: str) -> tuple[str, str]:
    # `{python}` is the interpreter running this tool. A bare `python` is not on PATH on
    # every host (measured 2026-10-27: it is absent on macOS, so a suite using it exited
    # 127 and every mutant "failed" without any test running).
    test = test.replace("{python}", shlex.quote(sys.executable))
    try:
        proc = subprocess.run(test, shell=True, cwd=tree, capture_output=True,
                              text=True, timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        return "MUTANT-NO-RUN", f"test timed out after {TIMEOUT}s"
    if proc.returncode < 0:  # a crash is not the test noticing
        return "MUTANT-NO-RUN", f"test died on signal {signal_name(-proc.returncode)}"
    if SIGNAL_EXIT_FLOOR < proc.returncode <= SIGNAL_EXIT_CEILING:
        # The shell's report of the same crash (128+N): also not the test noticing.
        return "MUTANT-NO-RUN", (
            f"test died on signal {signal_name(proc.returncode - SIGNAL_EXIT_FLOOR)} "
            f"(rc={proc.returncode})")
    if proc.returncode == 0:
        return "MUTANT-SURVIVED", "test passed with the guard broken"
    # A non-zero exit is NOT enough: a suite that cannot collect exits non-zero too, and
    # calling that a kill is the vacuous pass this tool exists to prevent (measured
    # 2026-10-27: a mutant that broke the import gave rc=2 and read as KILLED, and a
    # test command naming a missing interpreter gave rc=127 and read as KILLED too --
    # every mutant "passed" while nothing had run).
    output = proc.stdout + proc.stderr
    # Exit code FIRST. A test that ASSERTS on failure output can legitimately print
    # "ERROR collecting" in its own failure text (measured 2026-10-27: the tool's own
    # suite did, and a real kill was masked as NO-RUN). Only exit 1 is ambiguous, because
    # pytest also uses 1 for an INTERNALERROR, so the output decides just that case.
    if proc.returncode in BREAKAGE_CODES:
        return "MUTANT-NO-RUN", f"the suite could not run (rc={proc.returncode}), not a failing test"
    if proc.returncode == 1 and (why := BREAKAGE.search(output)):
        return "MUTANT-NO-RUN", f"the suite broke (rc=1), not a failing test: {why.group(0)}"
    # 126/127 mean the shell could not execute the command at all; any other code with a
    # runner-level error in its output (a missing binary, an unresolvable argument) is
    # the same thing. Neither is a test that ran and failed.
    why = BREAKAGE.search(output)
    if proc.returncode in (126, 127) or (proc.returncode > 1 and why):
        return "MUTANT-NO-RUN", (
            f"the test command did not run (rc={proc.returncode})"
            + (f": {why.group(0)}" if why else ""))
    return "MUTANT-KILLED", f"test failed (rc={proc.returncode})"


def repoint_test_root(tree: Path, target: Path) -> list[str]:
    """Rewrite `Path(__file__).resolve().parent.parent.parent` in copied tests.

    A suite that loads its script by walking up from `__file__` reads the ORIGINAL file
    from the real tree and reports a false SURVIVED. Measured 2026-10-27 on
    test_check_hindsight_credential.py. The copy keeps the test at `<copy>/tests/`, one
    level below the copy root, so the 3x-parent walk is replaced by the COPY ROOT and any
    further `.parent`/`/ "scripts"` in the test resolves inside the copy, where the
    mutant sits. Returns the files rewritten.
    """
    pattern = re.compile(r"Path\(__file__\)\.resolve\(\)(?:\.parent){3}\b")
    # The copy keeps the real shape (`<tmp>/<dirname>/<name>` + `<tmp>/<dirname>/tests/`),
    # one level deeper than `<tmp>`; in the real tree three `.parent` steps from
    # `scripts/tests/test_x.py` land on the repo root. Anchor there, so both
    # `<root>/"scripts"/name` and `<root>.parent/"scripts"/name` stay inside the copy.
    anchor = f"Path({str(tree.parent)!r}).resolve()"
    rewritten = []
    for test in sorted(tree.rglob("test_*.py")):
        text = test.read_text()
        if target.name not in text and target.stem not in text:
            continue  # this suite does not load the mutant, so its root is irrelevant
        new = pattern.sub(lambda _m: anchor, text)
        if new != text:
            test.write_text(new)
            rewritten.append(str(test.relative_to(tree)))
    return rewritten


def link_node_modules(root: Path, tree: Path) -> None:
    """Link the real node_modules into a copied JS/TS tree, so a suite runs without one.

    Without this a "tree" copy of a JS repo has no dependencies installed, the runner
    exits non-zero for a reason no test produced, and every mutant reads as KILLED.
    """
    if not (root / "package.json").is_file() or not (root / "node_modules").is_dir():
        return
    if (tree / "node_modules").exists():
        return
    (tree / "node_modules").symlink_to((root / "node_modules").resolve(), target_is_directory=True)


def run_one(file: str, substitutions, test: str, expect: str, keep: bool,
            tree_from: str | None = None) -> tuple[str, str]:
    source_path = Path(file).resolve()
    if not source_path.is_file():
        return "MUTANT-NO-RUN", f"no such file: {file}"
    mutated, why = build_mutant(source_path.read_text(), substitutions)
    if mutated is None:
        return "MUTANT-NO-RUN", why
    root = source_path.parent
    if tree_from is not None:
        root = (source_path.parent / tree_from).resolve()
        if not root.is_dir():
            return "MUTANT-NO-RUN", f"no such tree: {tree_from}"
    tmp = Path(tempfile.mkdtemp(prefix="mutation-"))
    try:
        # Mirror the real layout (`<root>/scripts/<name>` + `<root>/scripts/tests/`) so a
        # suite's `__file__`-relative root still lands on the mutant, not the original.
        tree = tmp / root.name
        shutil.copytree(root, tree,
                        ignore=shutil.ignore_patterns("__pycache__", ".pytest_cache", ".git",
                                                      "node_modules"))
        target = tree / source_path.relative_to(root)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(mutated)
        link_node_modules(root, tree)
        repointed = repoint_test_root(tree, target)
        verdict, detail = judge(tree, target, test, expect)
        if repointed:
            detail += f" | test root repointed in {', '.join(repointed)}"
        if keep and verdict != "MUTANT-NO-RUN":
            detail += f" | mutant kept at {target}"
            tmp = None  # leave it on disk for inspection
        return verdict, detail
    finally:
        if tmp is not None:
            shutil.rmtree(tmp, ignore_errors=True)


def load_suite(path: str) -> list[dict]:
    """Load the mutants. A relative `file` resolves against the suite's directory, so the
    suite runs from any cwd (the tool itself lives in scripts/, so a suite written at
    scripts/tests/mutants/<name>.json names files as `scripts/<name>.py`)."""
    mutants = json.loads(Path(path).read_text())
    if not isinstance(mutants, list) or not mutants:
        sys.exit(f"{path}: expected a non-empty JSON list of mutants")
    for i, m in enumerate(mutants):
        if not isinstance(m, dict) or not {"file", "test"} <= m.keys() or "substitute" not in m:
            sys.exit(f"{path}: mutant {i} needs file, substitute and test")
        m.setdefault("name", f"mutant-{i}")
        m.setdefault("expect", "kill")
    return mutants


def report(rows: list[tuple[str, str, str]]) -> int:
    for name, verdict, detail in rows:
        print(f"{verdict:16} {name:40} {detail}")
    killed = sum(verdict == "MUTANT-KILLED" and name != "baseline" for name, verdict, _ in rows)
    return killed


def selftest() -> int:
    """Drive the tool through every verdict it can reach, including the failing ones."""
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        guard = work / "guard.py"
        guard.write_text("def allowed(x):\n    return x > 0\n")
        # The test passes only while the guard is intact: a real mutant is killable.
        (work / "test_guard.py").write_text(
            "import sys, guard\nsys.exit(0 if guard.allowed(1) and not guard.allowed(-1) else 1)\n")
        (work / "always_green.py").write_text("import sys\nsys.exit(0)\n")
        # Shortcut: the selftest asserts on exit codes and the printed verdict, not on
        # the detail strings; if the contract grows a verdict, extend this list.
        cases = [
            # (args, expected exit, verdict that must appear)
            (["--file", str(guard), "--substitute", "return x > 0", "return True",
              "--test", f"{sys.executable} test_guard.py"], 0, "MUTANT-KILLED"),
            (["--file", str(guard), "--substitute", "return x > 0", "return x > -1",
              "--test", f"{sys.executable} test_guard.py"], 1, "MUTANT-SURVIVED"),
            # --expect survive: a passing test is the expected outcome (exit 0);
            # a failing test is a KILLED mutant and violates the expectation.
            (["--file", str(guard), "--substitute", "return x > 0", "return x > -1",
              "--test", f"{sys.executable} test_guard.py", "--expect", "survive"], 0,
             "MUTANT-SURVIVED"),
            (["--file", str(guard), "--substitute", "return x > 0", "return False",
              "--test", f"{sys.executable} test_guard.py", "--expect", "survive"], 1,
             "MUTANT-KILLED"),
            (["--file", str(guard), "--substitute", "nowhere", "x", "--test", "true"], 2,
             "MUTANT-NO-RUN"),
            (["--file", str(guard), "--substitute", "x", "y", "--test", "true"], 2,
             "MUTANT-NO-RUN"),
            # A signal-killed test is a crash, not the test noticing. `raise SystemExit(9)`
            # would NOT prove this: a non-zero exit is exactly what --expect kill wants.
            (["--file", str(guard), "--substitute", "return x > 0", "return True",
              "--test", f"{sys.executable} -c \"import os, signal; os.kill(os.getpid(), signal.SIGKILL)\""],
             2, "MUTANT-NO-RUN"),
            (["--file", str(guard), "--substitute", "return x > 0", "return True",
              "--test", f"{sys.executable} test_guard.py", "--keep"], 0, "mutant kept at"),
        ]
        suite = work / "suite.json"
        suite.write_text(json.dumps([
            {"name": "break-guard", "file": str(guard), "substitute": [["return x > 0", "return True"]],
             "test": f"{sys.executable} test_guard.py"},
            {"name": "green-test", "file": str(guard), "substitute": [["return x > 0", "return True"]],
             "test": f"{sys.executable} always_green.py"},
        ]))
        cases += [
            (["--suite", str(suite)], 1, "MUTANT-SURVIVED"),
            (["--suite", str(suite), "--min-killed", "1"], 1, "MUTANT-SURVIVED"),
        ]
        failed = 0
        for args, want_rc, want_text in cases:
            proc = subprocess.run([sys.executable, __file__, *args], capture_output=True, text=True)
            ok = proc.returncode == want_rc and want_text in proc.stdout
            failed += not ok
            print(f"{'ok  ' if ok else 'FAIL'} rc={proc.returncode} want={want_rc} "
                  f"{want_text!r} :: {' '.join(args[-4:])}")
            if not ok:
                print(proc.stdout + proc.stderr)
    print(f"selftest: {len(cases) - failed}/{len(cases)} cases behaved as specified")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Prove a check can actually fail (see module docstring).")
    ap.add_argument("--file")
    ap.add_argument("--substitute", nargs=2, action="append", metavar=("OLD", "NEW"), default=[])
    ap.add_argument("--test")
    ap.add_argument("--expect", choices=("kill", "survive"), default="kill")
    ap.add_argument("--keep", action="store_true", help="leave the mutant tree on disk")
    ap.add_argument("--tree", help="copy this root instead of the file's directory (relative to it)")
    ap.add_argument("--suite", help="JSON list of mutants, each judged in one call")
    ap.add_argument("--min-killed", type=int, help="require at least N kills (default: all)")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()

    if args.selftest:
        return selftest()

    if args.suite:
        if args.file or args.substitute or args.test:
            sys.exit("--suite cannot be combined with --file/--substitute/--test")
        mutants = load_suite(args.suite)
        # `scripts/…` in a suite resolves to the repo: walk up from the suite file until
        # the named file exists, so a suite runs from any cwd.
        here = Path(args.suite).resolve().parent
        for m in mutants:
            if not Path(m["file"]).is_absolute():
                for base in (here, *here.parents):
                    if (base / m["file"]).is_file():
                        m["file"] = str(base / m["file"])
                        break
        rows = []
        mismatched = 0
        for m in mutants:
            verdict, detail = run_one(m["file"], m["substitute"], m["test"], m["expect"],
                                      args.keep, m.get("tree"))
            rows.append((m["name"], verdict, detail))
            expected = "MUTANT-KILLED" if m["expect"] == "kill" else "MUTANT-SURVIVED"
            if verdict == "MUTANT-NO-RUN" or verdict != expected:
                mismatched += 1
        killed = report(rows)
        want = len(mutants) if args.min_killed is None else args.min_killed
        print(f"{killed}/{len(mutants)} mutants killed (minimum {want})")
        return 1 if mismatched or killed < want else 0

    if not (args.file and args.substitute and args.test):
        ap.error("need --file, --substitute OLD NEW and --test (or --suite / --selftest)")
    verdict, detail = run_one(args.file, args.substitute, args.test, args.expect, args.keep,
                              args.tree)
    print(f"{verdict} {detail}")
    if verdict == "MUTANT-NO-RUN":  # the mutant never applied: a refusal, not a verdict
        return 2
    expected = "MUTANT-KILLED" if args.expect == "kill" else "MUTANT-SURVIVED"
    return 0 if verdict == expected else 1


if __name__ == "__main__":
    sys.exit(main())
