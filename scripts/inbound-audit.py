#!/usr/bin/env python3
"""Audit the Paseo->provider inbound contract: which verbs Paseo can send, and
which fields each handler actually reads.

This is the inbound mirror of the outbound gate in
the pre-upgrade compatibility check's seam_delta.py script, which catches a
plugin calling a wire method a new DSH runtime dropped. Here the traffic flows
the other way -- Paseo sends verbs INTO this provider -- and nothing checked
that the two sides agree. It answers three questions:

  1. INTERNAL CONSISTENCY, always (needs no Paseo install): read the
     declarations in server/internal/inbound.ts and the `case` labels of
     dispatch() in server/provider.ts, then report a declared verb with no
     dispatch case, a provider-owned case with no declaration, a declared field
     whose read is unreachable for that verb (over-declared, which rots into a
     lie), and a field the handler reads that nothing declares (under-declared,
     the silent-undefined bug). Both sides are derived from the source text; no
     field or verb list is carried by hand.
  2. EXTERNAL DELTA, when a Paseo contract source is present: read the
     ProviderInput union from the SDK's dist/server/provider.d.ts (--sdk points
     at another install) and compare it with the dispatch set -- an SDK verb
     nothing handles (capability gap), a dispatch verb the SDK does not declare
     (expected for the provider-owned families, so labelled PROVIDER-OWNED
     rather than failed), and a field the SDK declares that the handler never
     reads (a field Paseo sends and we drop).
  3. VERDICT: exit 0 clean, exit 1 on any breaking finding, exit 2 when it
     could not run. A scan that parses nothing is exit 2, never "clean".

Reads are attributed per verb from the text: a `case` cluster shares one
handler body, verb-specific branches are found by their `input.type === "v"` or
`method === "v/w"` guards, a guard block that unconditionally throws or returns
ends that verb's path for good, and the final branch of a `? :` chain belongs to
the verbs the chain does not name. A read carrying a default or an optional
chain (`input.request ?? {}`) is not a contract requirement -- absence is
handled -- so only an unguarded read can be under-declared. A helper the group
hands its whole `input` to is followed: to another function in the file, or
through a relative import; a pass that cannot be resolved makes that group's
over-declared check advisory-only rather than a guess. Where the parser cannot
follow a construct it reports the file:line instead of passing.

What it deliberately does not check: the packaged Paseo app asar (--app is
accepted and says so, never parsed -- its extracted verb strings were ambiguous
when measured, so it is not trustworthy evidence); the semantics of the payloads
forwarded past the provider (the DSH host owns those, which is why `request` on
the schedule verbs is opaque on purpose); and runtime behaviour, which needs a
live host -- this is a static contract audit.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from bisect import bisect_right

EXIT_CLEAN = 0
EXIT_BREAKING = 1
EXIT_CANNOT_RUN = 2

BREAKING = "breaking"
ADVISORY = "advisory"

UNDER_DECLARED = "UNDER-DECLARED"       # reads a field no declaration covers
OVER_DECLARED = "OVER-DECLARED"         # declares a field whose read it never reaches
NO_CONTRACT = "HANDLER-NO-CONTRACT"     # provider-owned case, no declaration
NO_HANDLER = "DECLARED-NO-HANDLER"      # declared verb, no dispatch case
SDK_UNHANDLED = "SDK-VERB-UNHANDLED"    # SDK declares it, nothing handles it
SDK_DROPPED = "SDK-FIELD-DROPPED"       # SDK declares a field we never read
PROVIDER_OWNED = "PROVIDER-OWNED"       # provider verb, SDK silent: expected
UNPARSED = "UNPARSED"                   # a construct the audit could not read
CLAIM = "CLAIM"                         # a number a comment asserts
NOTE = "NOTE"

SEVERITY = {
    UNDER_DECLARED: BREAKING,
    NO_CONTRACT: BREAKING,
    NO_HANDLER: BREAKING,
    SDK_UNHANDLED: BREAKING,
    UNPARSED: BREAKING,           # unreadable is a finding, never a pass
    OVER_DECLARED: ADVISORY,
    SDK_DROPPED: ADVISORY,
    PROVIDER_OWNED: ADVISORY,
    CLAIM: ADVISORY,
    NOTE: ADVISORY,
}

NUMBER_WORDS = {
    "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
    "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12,
    "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16,
    "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20,
}
NUMBER_PATTERN = "|".join(NUMBER_WORDS)


class Findings:
    def __init__(self) -> None:
        self.items: list[dict] = []
        self.fatal: str | None = None

    def add(self, cls: str, message: str, *, severity: str | None = None,
            verb: str | None = None, field: str | None = None,
            file: str | None = None, line: int | None = None) -> None:
        self.items.append({
            "class": cls,
            "severity": severity or SEVERITY[cls],
            "message": message,
            "verb": verb,
            "field": field,
            "file": file,
            "line": line,
            "where": f"{file}:{line}" if file and line else (file or ""),
        })

    def cannot_run(self, message: str, *, file: str | None = None,
                   line: int | None = None) -> None:
        self.add(UNPARSED, message, file=file, line=line)
        self.fatal = message

    def breaking(self) -> list[dict]:
        return [f for f in self.items if f["severity"] == BREAKING]

    def advisory(self) -> list[dict]:
        return [f for f in self.items if f["severity"] == ADVISORY]


# ------------------------------- text scanning ------------------------------
# One scanner serves every parse: comments and the contents of string/template
# literals are blanked out with spaces (length preserved, so offsets and line
# numbers stay true), and every literal comes back with its value and span.
# Regexes then run on the masked text for structure; literals supply the strings.


REGEX_PREV_CHARS = set("=([{,:;!&|?+-*%<>^~")
REGEX_PREV_WORDS = {"return", "case", "typeof", "instanceof", "in", "of", "new",
                    "delete", "void", "do", "else", "yield", "await"}


def _regex_allowed(text: str, i: int) -> bool:
    """Is the `/` at i a regex literal rather than a division?

    The classic heuristic: a regex may follow an operator, an opener, a comma or
    a keyword; after a value (identifier, number, closing bracket, string) a `/`
    is division. Without this, the quotes inside a character class
    (`/['"]?/`) open a phantom string and swallow the rest of the file.
    """
    k = i - 1
    while k >= 0 and text[k] in " \t\r\n":
        k -= 1
    if k < 0:
        return True
    prev = text[k]
    if prev in REGEX_PREV_CHARS:
        return True
    if prev.isalnum() or prev in "_$":
        word_start = k
        while word_start >= 0 and (text[word_start].isalnum() or text[word_start] in "_$"):
            word_start -= 1
        return text[word_start + 1:k + 1] in REGEX_PREV_WORDS
    return False


def _scan_regex(text: str, i: int) -> int | None:
    """Index past the regex literal at i, or None when it does not close."""
    i += 1
    n = len(text)
    in_class = False
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "\n":
            return None
        if ch == "[":
            in_class = True
        elif ch == "]":
            in_class = False
        elif ch == "/" and not in_class:
            i += 1
            while i < n and (text[i].isalnum() or text[i] in "_$"):
                i += 1
            return i
        i += 1
    return None


def scan(text: str):
    """Blank comments, string/template contents and regex literals, length kept.

    Returns (masked, literals): `masked` is the same text with every non-code
    character turned into a space (newlines preserved, so offsets and line
    numbers stay true), and `literals` lists every string and template literal
    as (start, end, value). Regex literals are blanked but not returned -- only
    their extent matters.
    """
    out = list(text)
    literals: list[tuple[int, int, str]] = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c == "/" and i + 1 < n and text[i + 1] == "/":
            j = text.find("\n", i)
            j = n if j < 0 else j
            for k in range(i, j):
                out[k] = " "
            i = j
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            for k in range(i, min(j, n)):
                if out[k] != "\n":
                    out[k] = " "
            i = j
            continue
        if c == "/" and _regex_allowed(text, i):
            j = _scan_regex(text, i)
            if j is not None:
                for k in range(i, j):
                    if out[k] != "\n":
                        out[k] = " "
                i = j
                continue
        if c in "\"'`":
            quote = c
            start = i
            i += 1
            value = []
            while i < n:
                ch = text[i]
                if ch == "\\" and i + 1 < n:
                    value.append(text[i + 1])
                    i += 2
                    continue
                if ch == quote:
                    i += 1
                    break
                value.append(ch)
                i += 1
            literals.append((start, i, "".join(value)))
            for k in range(start, i):
                if out[k] != "\n":
                    out[k] = " "
            continue
        i += 1
    return "".join(out), literals


OPEN_TO_CLOSE = {"{": "}", "(": ")", "[": "]"}


def match_bracket(masked: str, i: int) -> int:
    """Index just past the bracket matching the opener at i."""
    stack: list[str] = []
    n = len(masked)
    while i < n:
        c = masked[i]
        if c in OPEN_TO_CLOSE:
            stack.append(OPEN_TO_CLOSE[c])
        elif c in ")}]":
            if stack and stack[-1] == c:
                stack.pop()
            if not stack:
                return i + 1
        i += 1
    return n


class Source:
    def __init__(self, path: str, text: str) -> None:
        self.path = path
        self.text = text
        self.masked, self.literals = scan(text)
        self._nl = [i for i, c in enumerate(text) if c == "\n"]

    def line(self, offset: int) -> int:
        return bisect_right(self._nl, offset) + 1

    def literal_after(self, pattern: str, start: int = 0, end: int | None = None):
        limit = len(self.masked) if end is None else end
        regex = re.compile(pattern)
        for s, e, value in self.literals:
            if start <= s and e <= limit and regex.search(self.masked[max(start, s - 60):s]):
                return s, e, value
        return None


def split_top_level(masked: str, start: int, end: int, sep: str = ","
                    ) -> list[tuple[int, int]]:
    """Spans of the elements separated by `sep` at depth 0 between start and end."""
    spans = []
    depth = 0
    seg = start
    for i in range(start, end):
        c = masked[i]
        if c in OPEN_TO_CLOSE:
            depth += 1
        elif c in ")}]":
            depth -= 1
        elif c == sep and depth == 0:
            spans.append((seg, i))
            seg = i + 1
    spans.append((seg, end))
    return [(a, b) for a, b in spans if masked[a:b].strip()]


# -------------------------- provider.ts: the dispatch set -------------------


class Group:
    """One `case` cluster: consecutive labels that share a handler body.

    `verbs` may be supplied for a region that has no labels of its own -- the
    connection wrapper send(), which every verb passes through.
    """

    def __init__(self, labels: list[tuple[str, int]], body: tuple[int, int],
                 verbs: list[str] | None = None) -> None:
        self.verbs = list(verbs) if verbs is not None else [verb for verb, _ in labels]
        self.labels = labels
        self.body = body


def parse_dispatch(src: Source) -> list[Group] | None:
    m = re.search(r"switch\s*\(\s*input\.type\s*\)\s*\{", src.masked)
    if m is None:
        return None
    switch_start = m.end() - 1
    switch_end = match_bracket(src.masked, switch_start)
    default = re.search(r"\bdefault\s*:", src.masked[switch_start:switch_end])
    body_end = switch_start + default.start() if default else switch_end

    labels = []
    for s, e, value in src.literals:
        if not (switch_start < s < body_end):
            continue
        prefix = src.masked[max(switch_start, s - 40):s]
        km = re.search(r"\bcase\s*$", prefix)
        if km is None:
            continue
        labels.append((value, s, e, s - (len(prefix) - km.start())))
    labels.sort(key=lambda item: item[3])
    if not labels:
        return None

    groups: list[Group] = []
    cluster = [(labels[0][0], labels[0][1])]
    body_start = labels[0][2] + 1
    for prev, cur in zip(labels, labels[1:]):
        if src.masked[prev[2] + 1:cur[3]].strip() == "":
            cluster.append((cur[0], cur[1]))
            continue
        groups.append(Group(cluster, (body_start, cur[3])))
        cluster = [(cur[0], cur[1])]
        body_start = cur[2] + 1
    groups.append(Group(cluster, (body_start, body_end)))
    return groups


def provider_families(src: Source) -> tuple[set[str], set[str]]:
    """Families the provider widened locally, and those it gates by prefix.

    Widened = a `fam.${string}` template in a provider-local input interface --
    the provider's own statement that this family is outside Paseo's union.
    Gated = the `input.type.startsWith("fam.")` prefix list that skips the SDK's
    capability gate in send(). Two denominators on purpose: a family present in
    one and not the other is itself worth saying out loud.
    """
    widened: set[str] = set()
    for s, e, value in src.literals:
        m = re.match(r"^([A-Za-z_]\w*)\.\$\{", value)
        if m and re.search(r"\btype\s*:\s*$", src.masked[max(0, s - 40):s]):
            widened.add(m.group(1))
    gated: set[str] = set()
    for s, e, value in src.literals:
        m = re.match(r"^([A-Za-z_]\w*)\.$", value)
        if m and re.search(r"startsWith\s*\(\s*$", src.masked[max(0, s - 40):s]):
            gated.add(m.group(1))
    return widened, gated


# ------------------------- provider.ts: who reads what ----------------------

GUARD = re.compile(r"(?:input\.type|method)\s*(!?==?=)\s*$")
ALIAS_BIND = re.compile(
    r"(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\(?\s*input\s*\.\s*([A-Za-z_$][\w$]*)")
INPUT_READ = re.compile(r"\binput\s*\.\s*([A-Za-z_$][\w$]*)")
CALL = re.compile(r"([A-Za-z_$][\w$]*)\s*\(([^()]*)\)")
WHOLE_INPUT = re.compile(r"(?<![\w$.])input(?!\s*\.)")


def function_span(src: Source, name: str):
    """Span of a named function, body brace found past its parameter list.

    The brace cannot be the first `{` after the name: a parameter may declare an
    object type (`input: { request?: Json }`), and taking that one ends the span
    inside the signature -- which silently reads no field at all.
    """
    m = re.search(r"(?:async\s+)?function\s+" + re.escape(name) + r"\s*\(", src.masked)
    if m is None:
        return None
    paren = src.masked.find("(", m.end() - 1)
    if paren < 0:
        return None
    close = match_bracket(src.masked, paren)
    brace = src.masked.find("{", close)
    if brace < 0:
        return None
    return (m.start(), match_bracket(src.masked, brace))


def envelope_reads(src: Source, verbs: list[str]) -> dict[str, set[str]]:
    """Fields the connection wrapper reads on the path of each verb.

    send() is the one layer every verb passes through: its catch block addresses
    request.failed by `input.requestId` (the contract says as much -- "every one
    of the eighteen echoes it"), while the prompt_result path only for
    session.prompt. Running the same attribution over send() keeps that
    distinction instead of crediting every verb with every field.
    """
    m = re.search(r"\b(?:async\s+)?send\s*\(\s*input\s*\)\s*\{", src.masked)
    if m is None:
        return {}
    group = Group([], (m.start(), match_bracket(src.masked, m.end() - 1)), verbs=list(verbs))
    per_verb, _required, _exits, _opaque = analyse_group(src, group, follow=False)
    return per_verb


def import_target(src: Source, name: str) -> str | None:
    """Resolve `{ name }` imported from a relative module to a file on disk."""
    for m in re.finditer(r"import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*[\"']([^\"']+)[\"']",
                         src.text):
        names = [n.strip().split(" as ")[0].strip() for n in m.group(1).split(",")]
        if name not in names:
            continue
        spec = m.group(2)
        if not spec.startswith("."):
            return None
        base = os.path.normpath(os.path.join(os.path.dirname(src.path), spec))
        for candidate in (re.sub(r"\.js$", ".ts", base), base + ".ts", base):
            if os.path.isfile(candidate):
                return candidate
    return None


def regions_for(src: Source, group: Group, follow: bool = True):
    """The group body plus every callee it hands its whole `input` to.

    A callee defined in the same file (dispatchTerminal) is parsed for its
    verb-specific branches. A callee imported from another module
    (scheduleWirePayload) is followed one level through the import. Anything
    else is reported as opaque: that group's over-declared check then says so
    instead of claiming a field is unread.
    """
    regions = [(group.body[0], group.body[1], src)]
    opaque: list[str] = []
    if not follow:
        # The wrapper's own reads only: following `dispatch(input)` here would
        # credit every verb with whatever any one handler block reads.
        return regions, opaque
    body = src.masked[group.body[0]:group.body[1]]
    for m in CALL.finditer(body):
        args = m.group(2)
        if not WHOLE_INPUT.search(args):
            continue
        span = function_span(src, m.group(1))
        if span is not None:
            regions.append((span[0], span[1], src))
            continue
        span = None
        target = import_target(src, m.group(1))
        if target is not None:
            try:
                with open(target, encoding="utf-8") as handle:
                    callee = Source(target, handle.read())
            except OSError:
                callee = None
            if callee is not None:
                span = function_span(callee, m.group(1))
                if span is not None:
                    regions.append((span[0], span[1], callee))
        if span is None:
            opaque.append(m.group(1))
    return regions, sorted(set(opaque))


def analyse_group(src: Source, group: Group, follow: bool = True):
    """Attribute every `input.<field>` read to the verbs that can reach it."""
    verbs = set(group.verbs)
    regions, opaque = regions_for(src, group, follow)
    reads: list[tuple[str, int, bool, set[str], Source]] = []
    exits: dict[str, int] = {}

    for start, end, region in regions:
        masked = region.masked
        lines = []
        line_start = start
        for i in range(start, end):
            if masked[i] == "\n":
                lines.append((line_start, i))
                line_start = i + 1
        lines.append((line_start, min(end, len(masked))))

        alias: dict[str, str] = {}
        zone = set(verbs)
        for a, b in lines:
            line = masked[a:b]
            if not line.strip():
                continue

            guards = []
            for s, e, value in region.literals:
                if not (a <= s < b):
                    continue
                lead = masked[max(a, s - 60):s]
                gm = GUARD.search(lead)
                if gm is None:
                    continue
                verb = value.replace("/", ".", 1) if "/" in value else value
                if verb not in verbs:
                    continue
                guards.append((s, verb, gm.group(1).startswith("!")))
            first_guard = guards[0][0] if guards else None
            stripped = line.lstrip()

            if guards and stripped.startswith(":"):
                head = stripped[1:].lstrip()
                if head.startswith("{") or not re.match(r"(?:input\.type|method)\b", head):
                    # Final branch of a `? :` chain: owned by the verbs the
                    # chain does not name.
                    chain = {verb for (_, verb, _neg) in guards}
                    back = a
                    for _ in range(40):
                        prev_end = back - 1
                        if prev_end <= start or masked[prev_end] != "\n":
                            break
                        prev_start = masked.rfind("\n", start, prev_end) + 1
                        text_prev = masked[prev_start:prev_end]
                        if not text_prev.strip():
                            break
                        for s, e, value in region.literals:
                            if not (prev_start <= s < prev_end):
                                continue
                            lead = masked[max(prev_start, s - 60):s]
                            if GUARD.search(lead) is None:
                                continue
                            chain.add(value.replace("/", ".", 1) if "/" in value else value)
                        if re.match(r"\s*(?:const|let|var)\b", text_prev) or \
                                text_prev.rstrip().endswith(";"):
                            break
                        back = prev_start
                    zone = (verbs - chain) | {verb for (_, verb, neg) in guards if not neg}
                else:
                    zone = {verb for (_, verb, _neg) in guards}
            elif guards:
                named = {verb for (_, verb, neg) in guards if not neg}
                negated = {verb for (_, verb, neg) in guards if neg}
                zone = named if named else (verbs - negated)

            def attribute(offset: int, _zone=zone, _first=first_guard) -> set[str]:
                if _first is not None and offset > _first:
                    right = {verb for (_, verb, neg) in guards if not neg}
                    return right or set(_zone)
                return set(_zone)

            for rm in INPUT_READ.finditer(line):
                name = rm.group(1)
                if name == "type":
                    continue
                tail = line[rm.end():rm.end() + 6].lstrip()
                required = not tail.startswith(("??", "?."))
                if "typeof " in " " + line[max(0, rm.start() - 14):rm.start()]:
                    required = False
                offset = a + rm.start()
                reads.append((name, offset, required, attribute(offset), region))

            for local, path in alias.items():
                for rm in re.finditer(r"\b" + re.escape(local) +
                                      r"\s*\.\s*([A-Za-z_$][\w$]*)", line):
                    tail = line[rm.end():rm.end() + 6].lstrip()
                    offset = a + rm.start()
                    reads.append((f"{path}.{rm.group(1)}", offset,
                                  not tail.startswith(("??", "?.")), attribute(offset), region))

            bm = ALIAS_BIND.search(line)
            if bm and bm.group(2) != "type":
                local, path = bm.group(1), bm.group(2)
                guarded = line[bm.end():bm.end() + 8].lstrip().startswith("??")
                alias[local] = path
                reads.append((path, a + bm.start(2), not guarded, set(zone), region))

            for s, verb, neg in guards:
                if neg:
                    continue
                brace = masked.find("{", s, b)
                if brace < 0:
                    continue
                block_end = match_bracket(masked, brace)
                block = re.sub(r"\s+", " ", masked[brace:block_end])
                if re.search(r"\b(?:if|else|switch|for|while)\b|\?", block):
                    continue
                if re.search(r"\b(?:throw|return)\b", block):
                    exits.setdefault(verb, block_end)

            if line.rstrip().endswith((";", "}")):
                zone = set(verbs)

    per_verb: dict[str, set[str]] = {verb: set() for verb in group.verbs}
    for path, offset, _required, verbs_here, _region in reads:
        for verb in verbs_here & set(per_verb):
            if verb in exits and offset > exits[verb]:
                continue
            per_verb[verb].add(path)
    required = [(p, o, {verb for verb in v if not (verb in exits and o > exits[verb])}, r)
                for (p, o, req, v, r) in reads if req]
    return per_verb, [item for item in required if item[2]], exits, opaque


# -------------------- inbound.ts: the declared contracts ---------------------


class Contract:
    def __init__(self, verb: str, offset: int, fields: list[tuple[str, bool, int, int]],
                 read_by: tuple[str, int] | None = None) -> None:
        self.verb = verb
        self.offset = offset
        self.fields = fields          # (path, required, offset, line)
        self.read_by = read_by        # (cited readBy string, its offset)


def parse_inbound(src: Source):
    consts: dict[str, tuple[str, bool, int]] = {}
    for m in re.finditer(r"const\s+([A-Z][A-Z0-9_]*)\s*:\s*InboundField\s*=\s*\{", src.masked):
        opener = m.end() - 1
        end = match_bracket(src.masked, opener)
        path = src.literal_after(r"\bpath\s*:\s*$", opener, end)
        if path is None:
            continue
        required = re.search(r"required\s*:\s*(true|false)", src.masked[opener:end])
        consts[m.group(1)] = (path[2], (required.group(1) == "true") if required else True,
                              path[0])

    strings: dict[str, tuple[str, int]] = {}
    for cm in re.finditer(r"const\s+([A-Z][A-Z0-9_]*)\s*=\s*", src.masked):
        lit = src.literal_after(r"=\s*$", cm.start(), cm.start() + 200)
        if lit is not None:
            strings[cm.group(1)] = (lit[2], lit[0])

    m = re.search(r"INBOUND_CONTRACTS[^=]*=\s*new\s+Map\(\s*\[", src.masked)
    if m is None:
        return None, "no INBOUND_CONTRACTS Map literal"
    arr = src.masked.find("[", m.end() - 1)
    arr_end = match_bracket(src.masked, arr)
    contracts: list[Contract] = []
    for a, b in split_top_level(src.masked, arr + 1, arr_end - 1):
        element = src.masked[a:b]
        fields: list[tuple[str, bool, int, int]] = []
        fm = re.search(r"fields\s*:\s*\[", element)
        if fm is not None:
            fstart = a + fm.end() - 1
            fend = match_bracket(src.masked, fstart)
            for ident in re.finditer(r"[A-Za-z_$][\w$]*", src.masked[fstart + 1:fend - 1]):
                if ident.group(0) in consts:
                    path, required, off = consts[ident.group(0)]
                    fields.append((path, required, off, src.line(off)))
            if not fields:
                return None, f"a fields list at line {src.line(fstart)} names no known constant"
        read_by = None
        rm = re.search(r"readBy\s*:\s*([A-Za-z_$][\w$]*)", element)
        if rm is not None and rm.group(1) in strings:
            read_by = strings[rm.group(1)]
        else:
            rb_lit = src.literal_after(r"readBy\s*:\s*$", a, b)
            if rb_lit is not None:
                read_by = (rb_lit[2], rb_lit[0])
        spread = re.search(r"\.\.\.\s*([A-Za-z_$][\w$]*)\s*\.\s*map\s*\(", element)
        if spread:
            list_name = spread.group(1)
            lm = re.search(r"const\s+" + re.escape(list_name) + r"\s*(?::[^=]+)?=\s*\[",
                           src.masked)
            if lm is None:
                return None, (f"verb list {list_name} not found "
                              f"(line {src.line(a + spread.start())})")
            lstart = lm.end() - 1
            lend = match_bracket(src.masked, lstart)
            for s, e, value in src.literals:
                if lstart < s < lend:
                    contracts.append(Contract(value, s, fields, read_by))
            continue
        verb_lit = src.literal_after(r"\bverb\s*:\s*$", a, b)
        if verb_lit is None:
            return None, f"unrecognised contract element at line {src.line(a)}"
        if not fields:
            return None, (f"contract {verb_lit[2]} at line {src.line(verb_lit[0])} "
                          "declares no field")
        contracts.append(Contract(verb_lit[2], verb_lit[0], fields, read_by))
    if not contracts:
        return None, "INBOUND_CONTRACTS parsed to zero verbs"
    return contracts, consts


# ------------------------------ SDK: ProviderInput --------------------------


class SdkVerb:
    def __init__(self, verb: str, offset: int,
                 fields: list[tuple[str, bool, int]]) -> None:
        self.verb = verb
        self.offset = offset
        self.fields = fields          # (name, required, offset)


def parse_sdk(path: str):
    try:
        with open(path, encoding="utf-8") as handle:
            src = Source(path, handle.read())
    except OSError as error:
        return None, f"cannot read {path}: {error.strerror}"
    m = re.search(r"export\s+type\s+ProviderInput\s*=", src.masked)
    if m is None:
        return None, "no `export type ProviderInput =` in the SDK contract"
    start = m.end()
    end = -1
    depth = 0
    for i in range(start, len(src.masked)):
        c = src.masked[i]
        if c in OPEN_TO_CLOSE:
            depth += 1
        elif c in ")}]":
            depth -= 1
        elif c == ";" and depth == 0:
            end = i
            break
    if end < 0:
        return None, "the ProviderInput union has no terminator"
    verbs: list[SdkVerb] = []
    for a, b in split_top_level(src.masked, start, end, "|"):
        variant = src.masked[a:b]
        if not variant.strip().startswith("{"):
            continue
        type_lit = src.literal_after(r"\btype\s*:\s*$", a, b)
        if type_lit is None:
            continue
        opener = src.masked.find("{", a, b)
        inner_end = match_bracket(src.masked, opener) - 1
        fields = []
        for ma, mb in split_top_level(src.masked, opener + 1, inner_end, ";"):
            member = src.masked[ma:mb]
            mm = re.match(r"\s*([A-Za-z_$][\w$]*)\s*(\??)\s*:", member)
            if mm is None or mm.group(1) == "type":
                continue
            fields.append((mm.group(1), mm.group(2) != "?", ma + member.find(mm.group(1))))
        verbs.append(SdkVerb(type_lit[2], type_lit[0], fields))
    if not verbs:
        return None, "the ProviderInput union parsed to zero verbs"
    return (src, verbs, (src.line(m.start()), src.line(end))), None


def sdk_version(dts_path: str) -> str | None:
    directory = os.path.dirname(os.path.abspath(dts_path))
    for _ in range(4):
        candidate = os.path.join(directory, "package.json")
        if os.path.isfile(candidate):
            try:
                with open(candidate, encoding="utf-8") as handle:
                    pkg = json.load(handle)
                return f"{pkg.get('name')} {pkg.get('version')}"
            except (OSError, json.JSONDecodeError):
                return None
        parent = os.path.dirname(directory)
        if parent == directory:
            break
        directory = parent
    return None


# ---------------------------------- audit -----------------------------------


def audit(root: str, sdk_path: str | None, app: str | None,
          findings: Findings) -> dict:
    report: dict = {"root": root, "inputs": {}, "counts": {}, "notes": []}
    provider_path = os.path.join(root, "server", "provider.ts")
    inbound_path = os.path.join(root, "server", "internal", "inbound.ts")

    sources = {}
    for label, path in (("provider", provider_path), ("inbound", inbound_path)):
        try:
            with open(path, encoding="utf-8") as handle:
                sources[label] = Source(path, handle.read())
            report["inputs"][label] = path
        except OSError as error:
            findings.cannot_run(
                f"cannot read {path}: {error.strerror} -- this half cannot be checked, "
                "so the run is not a pass", file=path)
            return report

    provider = sources["provider"]
    groups = parse_dispatch(provider)
    if not groups:
        findings.cannot_run(
            "no `switch (input.type)` case labels parsed from the provider -- the "
            "dispatch surface could not be read", file=provider_path)
        return report

    widened, gated = provider_families(provider)
    families = widened | gated
    if not families:
        findings.cannot_run(
            "no provider-owned verb family found (no `fam.${string}` widened input and no "
            "startsWith guard), so the provider-owned set is undeterminable", file=provider_path)
        return report
    for extra in sorted(widened - gated):
        findings.add(NOTE, f"family {extra}.* is widened locally but not skipped by the "
                           "capability gate in send()", file=provider_path)
    for extra in sorted(gated - widened):
        findings.add(NOTE, f"family {extra}.* is skipped by the capability gate in send() "
                           "but has no widened local input type", file=provider_path)

    contracts, consts = parse_inbound(sources["inbound"])
    if contracts is None:
        findings.cannot_run(
            f"the inbound declarations could not be read ({consts}) -- with no declaration "
            "side there is nothing to check", file=inbound_path)
        return report

    handled: dict[str, tuple[str, int]] = {}
    for group in groups:
        for verb, offset in group.labels:
            handled.setdefault(verb, (provider_path, provider.line(offset)))
    declared = {contract.verb: contract for contract in contracts}
    provider_verbs = {verb for verb in handled if verb.split(".", 1)[0] in families}

    envelope = envelope_reads(provider, sorted(handled))
    if not envelope:
        findings.add(NOTE, "send() could not be located, so the fields the connection "
                           "wrapper reads on each verb's path were not counted",
                     file=rel(root, provider_path))

    report["counts"].update({
        "dispatch_verbs": len(handled),
        "provider_owned_verbs": len(provider_verbs),
        "sdk_declared_verbs": len(handled) - len(provider_verbs),
        "declared_contracts": len(declared),
        "declared_fields": sum(len(c.fields) for c in contracts),
        "provider_families": sorted(families),
    })

    # -- question 1a: the two verb sets agree ------------------------------
    for verb in sorted(declared):
        if verb not in handled:
            findings.add(NO_HANDLER,
                         f"{verb} is declared in the inbound contract but dispatch() has no "
                         "case for it -- the contract promises a handler that does not exist",
                         verb=verb, file=rel(root, inbound_path),
                         line=sources["inbound"].line(declared[verb].offset))
    for verb in sorted(provider_verbs):
        if verb not in declared:
            file, line = handled[verb]
            findings.add(NO_CONTRACT,
                         f"{verb} is dispatched as provider-owned but has no declaration in "
                         "inbound.ts -- a handler with no contract (assertInbound fails closed "
                         "on it)", verb=verb, file=rel(root, file), line=line)

    # -- question 1b: the two field sets agree -----------------------------
    analysed: dict[str, tuple[dict[str, set[str]], list]] = {}
    verb_regions: dict[str, list[tuple[str, int, int]]] = {}
    read_sites = 0
    read_paths: set[str] = set()
    for group in groups:
        per_verb, required_reads, _exits, opaque = analyse_group(provider, group)
        read_sites += len(required_reads)
        for verb, paths in per_verb.items():
            read_paths |= paths
        spans = [(rel(root, region.path), region.line(start),
                  region.line(max(start, end - 1)))
                 for start, end, region in regions_for(provider, group)[0]]
        for verb in group.verbs:
            verb_regions[verb] = spans
        analysed[group.verbs[0]] = (per_verb, required_reads)
        if not required_reads and not any(per_verb.values()):
            findings.add(UNPARSED,
                         "no field read could be attributed to "
                         f"{', '.join(group.verbs)}", verb=group.verbs[0],
                         file=provider_path, line=provider.line(group.body[0]))
            continue
        for verb in group.verbs:
            contract = declared.get(verb)
            if contract is None:
                continue
            declared_paths = {path for path, _required, _off, _line in contract.fields}
            read_here = per_verb.get(verb, set()) | envelope.get(verb, set())
            for path, required, _off, line in contract.fields:
                if path in read_here:
                    continue
                if opaque:
                    findings.add(NOTE,
                                 f"{verb}: field {path!r} looks unread, but the handler hands "
                                 f"its whole input to {', '.join(opaque)} (not parsed), so it "
                                 "is not called over-declared", verb=verb, field=path,
                                 file=rel(root, inbound_path), line=line)
                    continue
                findings.add(OVER_DECLARED,
                             f"{verb} declares field {path!r} "
                             f"({'required' if required else 'optional'}) but no read of it is "
                             "reachable for that verb -- an over-declared field rots into a lie",
                             verb=verb, field=path, file=rel(root, inbound_path), line=line)
            for read_path, offset, verbs_here, region in required_reads:
                if verb not in verbs_here:
                    continue
                # Exact match only. A declaration of the parent object does not
                # declare an inner field: `request` being an object still leaves
                # `request.id` undefined when the daemon omits it, which is the
                # silent-undefined bug this check exists for.
                if read_path in declared_paths:
                    continue
                findings.add(UNDER_DECLARED,
                             f"{verb} reads {read_path!r} and no declaration covers it -- the "
                             "value arrives as undefined and the feature half-works with "
                             "nothing naming the field", verb=verb, field=read_path,
                             file=rel(root, region.path), line=region.line(offset))

    read_paths |= {path for paths in envelope.values() for path in paths}
    report["counts"]["required_read_sites"] = read_sites
    report["counts"]["read_paths"] = len(read_paths)

    # -- question 2: the Paseo SDK delta -----------------------------------
    parsed = None
    if sdk_path is not None:
        parsed, problem = parse_sdk(sdk_path)
        if parsed is None:
            findings.cannot_run(f"the SDK contract could not be read: {problem}", file=sdk_path)
        else:
            sdk_src, sdk_verbs, union_span = parsed
            report["counts"]["sdk_verbs"] = len(sdk_verbs)
            report["counts"]["sdk_fields"] = sum(len(v.fields) for v in sdk_verbs)
            report["counts"]["sdk_version"] = sdk_version(sdk_path)
            report["inputs"]["sdk"] = sdk_path
            by_verb = {verb.verb: verb for verb in sdk_verbs}
            for verb in sorted(by_verb):
                if verb not in handled:
                    findings.add(SDK_UNHANDLED,
                                 f"the SDK declares {verb} and dispatch() has no case for it -- "
                                 "capability gap; closing it costs one case label plus the "
                                 "handler the SDK's own variant describes", verb=verb,
                                 file=rel(root, sdk_path), line=sdk_src.line(by_verb[verb].offset))
            owned: dict[str, list[str]] = {}
            for verb in sorted(handled):
                if verb in by_verb:
                    continue
                file, line = handled[verb]
                family = verb.split(".", 1)[0]
                if family in families:
                    owned.setdefault(family, []).append(verb)
                else:
                    findings.add(SDK_UNHANDLED,
                                 f"dispatch() handles {verb} but the SDK union does not declare "
                                 "it -- a case the daemon can never send", verb=verb, file=file,
                                 line=line)
            for family, verbs in sorted(owned.items()):
                file, line = handled[verbs[0]]
                findings.add(PROVIDER_OWNED,
                             f"{family}.* -- {len(verbs)} verb(s) provider-owned and absent "
                             "from the SDK's ProviderInput union as expected "
                             f"({', '.join(verbs)})", file=rel(root, file), line=line)
            for verb, sdk_verb in by_verb.items():
                if verb not in analysed:
                    continue
                group = next(g for g in groups if verb in g.verbs)
                per_verb, _required = analysed[group.verbs[0]]
                read_here = per_verb.get(verb, set()) | envelope.get(verb, set())
                for name, required, offset in sdk_verb.fields:
                    if any(name == p or name.startswith(p + ".") or p.startswith(name + ".")
                           for p in read_here):
                        continue
                    findings.add(SDK_DROPPED,
                                 f"{verb}: the SDK declares field {name!r} "
                                 f"({'required' if required else 'optional'}) and the handler "
                                 "never reads it -- a field Paseo sends and we drop",
                                 verb=verb, field=name, file=rel(root, sdk_path),
                                 line=sdk_src.line(offset),
                                 severity=BREAKING if required else ADVISORY)
            report["counts"]["sdk_union_lines"] = list(union_span)

    if sdk_path is None:
        report["notes"].append(
            "SDK-MISSING: no Paseo contract source at the default path, so the external "
            "delta (question 2) did not run; question 1 still covered every verb and field")
        findings.add(NOTE,
                     "SDK-MISSING: the Paseo contract source is not installed, so only the "
                     "internal consistency half ran (--sdk <path> runs the delta)")

    if app is not None:
        report["notes"].append(
            "APP-ASAR-OUT-OF-SCOPE: --app was accepted and the packaged asar is never parsed; "
            "the verb strings measured out of it were ambiguous, so it is not evidence")
        findings.add(NOTE,
                     "--app accepted but out of scope: the packaged asar is not parsed (its "
                     "extracted verb strings are ambiguous, so it is not evidence)")

    claim_check(sources["inbound"], report, findings, parsed, handled, families,
                contracts, root, verb_regions)
    return report


def rel(root: str, path: str) -> str:
    return os.path.relpath(path, root) if path.startswith(root) else path


def claim_check(inbound: Source, report: dict, findings: Findings, parsed,
                handled: dict, families: set[str], contracts: list[Contract],
                root: str, verb_regions: dict[str, list[tuple[str, int, int]]]) -> None:
    """Check the counts and source citations a reader will trust.

    Three claims, each measured against the sources rather than eyeballed: the
    number of verbs the header says the SDK declares, the number it says are
    provider-owned, and every `file:line` range a declaration cites for where
    its handler lives. A range that no longer holds its case labels is how a
    contract rots into a lie, so it is reported (advisory) with the true span.
    """
    cut = inbound.masked.find("export const INBOUND_INVALID")
    header = inbound.text[:cut if cut > 0 else len(inbound.text)]
    # A comment wraps mid-sentence; flatten the decoration without moving a
    # single offset, so the line numbers reported stay true.
    header = re.sub(r"\n\s*\*\s?", lambda m: " " * len(m.group(0)), header)
    header = re.sub(r"^\s*//\s?", lambda m: " " * len(m.group(0)), header, flags=re.M)
    provider_owned = {verb for verb in handled if verb.split(".", 1)[0] in families}
    sdk_verbs = len(handled) - len(provider_owned)

    for m in re.finditer(r"declares\s+(\d+|" + NUMBER_PATTERN + r")\s+verbs", header):
        token = m.group(1)
        claimed = NUMBER_WORDS.get(token, int(token) if token.isdigit() else None)
        if claimed is None:
            continue
        if claimed == sdk_verbs:
            tail = ("the SDK's own union count is compared above" if parsed is not None
                    else "measured from the dispatch set, with no SDK installed")
            report["notes"].append(
                f"CLAIM-OK: the header's '{claimed} verbs' matches the {sdk_verbs} verbs "
                f"that are not provider-owned ({tail})")
        else:
            findings.add(CLAIM,
                         f"the header says the SDK declares {claimed} verbs; the SDK contract "
                         f"declares {sdk_verbs}", file=rel(root, inbound.path),
                         line=inbound.line(m.start()))

    for m in re.finditer(r"(?:^|\s)the\s+(\d+|" + NUMBER_PATTERN + r")\s+verbs", header):
        token = m.group(1)
        claimed = NUMBER_WORDS.get(token, int(token) if token.isdigit() else None)
        if claimed is None:
            continue
        if claimed == len(provider_owned):
            report["notes"].append(
                f"CLAIM-OK: the header's '{claimed} provider-owned verbs' matches "
                f"dispatch()'s {len(provider_owned)}")
        else:
            findings.add(CLAIM,
                         f"the header says {claimed} provider-owned verbs; dispatch() has "
                         f"{len(provider_owned)}", file=rel(root, inbound.path),
                         line=inbound.line(m.start()))

    owned_lines = sorted(handled[verb][1] for verb in provider_owned if verb in handled)
    for m in re.finditer(r"dispatch\(\)\s*handles\s*\(?\s*provider\.ts:(\d+)-(\d+)", header):
        lo, hi = int(m.group(1)), int(m.group(2))
        inside = [line for line in owned_lines if lo <= line <= hi]
        if len(inside) == len(owned_lines):
            report["notes"].append(
                f"CLAIM-OK: provider.ts:{lo}-{hi} holds every provider-owned case label")
        else:
            findings.add(CLAIM,
                         f"the header cites provider.ts:{lo}-{hi} for the provider-owned "
                         f"cases, but only {len(inside)} of {len(owned_lines)} labels fall "
                         f"inside it -- they run L{owned_lines[0]}-L{owned_lines[-1]}",
                         file=rel(root, inbound.path), line=inbound.line(m.start()))

    for m in re.finditer(r"(provider\.d\.ts|provider\.js)\s*L(\d+)\s*-\s*L(\d+)", header):
        if parsed is None:
            continue
        actual = parsed[2]
        if (int(m.group(2)), int(m.group(3))) == actual:
            report["notes"].append(
                f"CLAIM-OK: the header's {m.group(1)} L{m.group(2)}-L{m.group(3)} matches the "
                "union's actual span")
        else:
            findings.add(CLAIM,
                         f"the header cites {m.group(1)} L{m.group(2)}-L{m.group(3)} for the "
                         f"union; the union runs L{actual[0]}-L{actual[1]} in "
                         f"{rel(root, parsed[0].path)}", file=rel(root, inbound.path),
                         line=inbound.line(m.start()))

    citations: dict[tuple[str, int], list[str]] = {}
    for contract in contracts:
        if contract.read_by is not None:
            citations.setdefault(contract.read_by, []).append(contract.verb)
    for (text, offset), verbs in sorted(citations.items()):
        m = re.search(r"provider\.ts:(\d+)-(\d+)", text)
        if m is None:
            continue
        lo, hi = int(m.group(1)), int(m.group(2))
        lines = [handled[verb][1] for verb in verbs if verb in handled]

        def covered(verb: str) -> bool:
            # readBy may cite the case labels themselves, or the handler body a
            # cluster delegates to; either way the range has to hold all of it.
            if lo <= handled[verb][1] <= hi:
                return True
            return any(lo <= start and end <= hi
                       for extent, start, end in verb_regions.get(verb, [])
                       if extent.endswith("provider.ts"))

        outside = [verb for verb in verbs if verb in handled and not covered(verb)]
        if not outside:
            report["notes"].append(
                f"CLAIM-OK: readBy '{text}' holds the labels or handler body of all "
                f"{len(verbs)} of its verbs")
            continue
        findings.add(CLAIM,
                     f"readBy says '{text}', and it holds neither the case labels "
                     f"(L{min(lines)}-L{max(lines)}) nor the handler body of "
                     f"{len(outside)} of its {len(verbs)} verbs",
                     file=rel(root, inbound.path), line=inbound.line(offset))


# ----------------------------------- CLI ------------------------------------


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="inbound-audit.py",
        description=(
            "Audit the Paseo->provider inbound contract: the verb sets and payload fields of "
            "server/internal/inbound.ts, the dispatch() cases in server/provider.ts, and the "
            "Paseo plugin SDK's ProviderInput union."),
        epilog=(
            "EXIT CODES\n"
            "  0  clean -- every verb and every field on both sides agrees. Advisory findings "
            "may still be printed, labelled advisory, and never change the code.\n"
            "  1  breaking finding -- a field a handler reads that nothing declares, a "
            "provider-owned verb with no contract, a declared verb with no handler, an SDK "
            "verb nothing handles, or a construct the audit could not read.\n"
            "  2  could not run -- a required source file is missing or unreadable, no case "
            "labels parsed, no inbound declarations parsed, or the provider-owned families "
            "could not be determined. A scan that parses nothing is never reported as "
            "clean.\n"
            "\n"
            "NOT CHECKED: the packaged Paseo app asar. --app is accepted so the flag exists, "
            "but the asar is never parsed: the verb strings extracted from it were "
            "ambiguous, so it is not trustworthy evidence.\n"
            "\n"
            "EXAMPLES\n"
            "  scripts/inbound-audit.py\n"
            "  scripts/inbound-audit.py --sdk /other/node_modules/@getpaseo/plugin/dist"
            "/server/provider.d.ts\n"
            "  scripts/inbound-audit.py --json /tmp/inbound-audit.json\n"),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--root",
                        default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        help="provider checkout to audit (default: this script's parent)")
    parser.add_argument("--sdk", default=None,
                        help="Paseo provider.d.ts to compare against (default: "
                             "<root>/node_modules/@getpaseo/plugin/dist/server/provider.d.ts "
                             "when present)")
    parser.add_argument("--app", default=None,
                        help="accepted and reported as out of scope: the packaged asar is "
                             "never parsed")
    parser.add_argument("--json", default=None, metavar="PATH",
                        help="write the machine-readable result to PATH")
    parser.add_argument("--quiet", action="store_true", help="print only the verdict line")
    args = parser.parse_args(argv)

    findings = Findings()
    sdk_path = args.sdk
    if sdk_path is None:
        candidate = os.path.join(args.root, "node_modules", "@getpaseo", "plugin",
                                 "dist", "server", "provider.d.ts")
        if os.path.isfile(candidate):
            sdk_path = candidate
    report = audit(args.root, sdk_path, args.app, findings)

    breaking = findings.breaking()
    if findings.fatal is not None:
        code = EXIT_CANNOT_RUN
    elif breaking:
        code = EXIT_BREAKING
    else:
        code = EXIT_CLEAN

    payload = {
        "tool": "inbound-audit",
        "version": 1,
        "root": args.root,
        "inputs": report.get("inputs", {}),
        "counts": report.get("counts", {}),
        "notes": report.get("notes", []),
        "findings": findings.items,
        "breaking": len(breaking),
        "advisory": len(findings.advisory()),
        "exit_code": code,
        "verdict": {EXIT_CLEAN: "CLEAN", EXIT_BREAKING: "BREAKING",
                    EXIT_CANNOT_RUN: "COULD-NOT-RUN"}[code],
    }
    if args.json:
        with open(args.json, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2)
            handle.write("\n")

    if not args.quiet:
        print_summary(payload, findings)
    print(f"inbound-audit: {payload['verdict']} (exit {code})")
    return code


def print_summary(payload: dict, findings: Findings) -> None:
    counts = payload["counts"]
    print(f"inbound-audit: {payload['root']}")
    if "dispatch_verbs" in counts:
        label = ("SDK-declared" if "sdk_verbs" in counts else "not provider-owned")
        print(f"  dispatch()    {counts['dispatch_verbs']} verb(s) in server/provider.ts "
              f"-- {counts['sdk_declared_verbs']} {label}, "
              f"{counts['provider_owned_verbs']} provider-owned "
              f"({', '.join(counts.get('provider_families', []))})")
    if "declared_contracts" in counts:
        print(f"  declarations  {counts['declared_contracts']} verb(s), "
              f"{counts['declared_fields']} field declaration(s) in server/internal/inbound.ts")
    if "read_paths" in counts:
        print(f"  handler reads {counts['required_read_sites']} required read site(s) over "
              f"{counts['read_paths']} distinct field path(s) in server/provider.ts")
    if "sdk_verbs" in counts:
        print(f"  paseo sdk     {counts['sdk_verbs']} verb(s), {counts['sdk_fields']} field(s)"
              f" -- {counts.get('sdk_version') or 'version unknown'} "
              f"({payload['inputs'].get('sdk')})")
    for note in payload["notes"]:
        print(f"  {note}")
    if findings.items:
        print(f"findings: {len(findings.breaking())} breaking, "
              f"{len(findings.advisory())} advisory")
        for finding in findings.items:
            print(f"  [{finding['severity'].upper()}] {finding['class']} "
                  f"{finding['where'] or '(no location)'} -- {finding['message']}")
    else:
        print("findings: none")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
