#!/usr/bin/env python3
"""UI locale structure, ICU MessageFormat, and inline tag/link validator."""

from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import re
from typing import Any, Dict, List, Optional, Set, Tuple

PLURAL_CATEGORIES = {"zero", "one", "two", "few", "many", "other"}
VOID_HTML_TAGS = {"br", "hr", "wbr"}
EDITORIAL_HTML_TAGS = VOID_HTML_TAGS | {
    "p",
    "span",
    "strong",
    "em",
    "b",
    "i",
    "u",
    "code",
    "bdi",
    "ul",
    "ol",
    "li",
    "small",
    "sub",
    "sup",
}
LINK_TAGS = {"a"}
ALLOWED_HTML_TAGS = EDITORIAL_HTML_TAGS | LINK_TAGS
DISALLOWED_HTML_TAGS = {
    "script",
    "style",
    "iframe",
    "object",
    "embed",
    "form",
    "input",
    "button",
    "textarea",
    "select",
    "svg",
    "math",
    "img",
    "video",
    "audio",
    "link",
    "meta",
    "base",
}
LINK_FUNCTIONAL_ATTRS = ("href", "target", "rel", "class")
IGNORED_HTML_ATTRS = {"aria-label", "title", "alt", "dir", "lang"}

ARG_NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]*|[0-9]+")
TAG_NAME_RE = re.compile(r"[A-Za-z][A-Za-z0-9-]*")
ATTR_RE = re.compile(
    r'([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s"\'=<>`]+)))?'
)

# Per-path optional grammar/app arguments: (expected_kind, allowed_selectors_or_None)
OPTIONAL_PREFIX_ARGS: Dict[str, Dict[str, Tuple[str, Optional[Set[str]]]]] = {
    "notification.types.": {
        "kind": ("select", {"image", "comment", "submission", "other"}),
        "hasPoint": ("select", {"yes", "no", "other"}),
        "subjectCap": ("value", None),
    },
}
OPTIONAL_EXACT_ARGS: Dict[str, Dict[str, Tuple[str, Optional[Set[str]]]]] = {
    "intel.pageTitle": {
        "site": ("value", None),
    },
}


# --------- Recursive-descent ICU MessageFormat parser ----------
def parse_icu(text: str) -> Tuple[List[Tuple[Any, ...]], List[str]]:
    """Parse ICU MessageFormat string into AST nodes and syntax error list."""
    n = len(text)
    errors: List[str] = []

    def skip_ws(pos: int) -> int:
        while pos < n and text[pos].isspace():
            pos += 1
        return pos

    def parse_msg(pos: int, stop_on_close: bool, in_plural: bool) -> Tuple[List[Tuple[Any, ...]], int]:
        nodes: List[Tuple[Any, ...]] = []
        buf: List[str] = []

        def flush() -> None:
            if buf:
                nodes.append(("text", "".join(buf)))
                buf.clear()

        while pos < n:
            ch = text[pos]
            if ch == "'":
                if pos + 1 < n and text[pos + 1] == "'":
                    buf.append("'")
                    pos += 2
                    continue
                if pos + 1 < n and (text[pos + 1] in "{}" or (in_plural and text[pos + 1] == "#")):
                    pos += 1
                    while pos < n:
                        if text[pos] == "'":
                            if pos + 1 < n and text[pos + 1] == "'":
                                buf.append("'")
                                pos += 2
                            else:
                                pos += 1
                                break
                        else:
                            buf.append(text[pos])
                            pos += 1
                    continue
                buf.append("'")
                pos += 1
                continue
            if ch == "}":
                if stop_on_close:
                    flush()
                    return nodes, pos + 1
                errors.append(f"unmatched '}}' at index {pos}")
                pos += 1
                continue
            if ch == "{":
                flush()
                node, pos = parse_arg(pos + 1)
                if node is not None:
                    nodes.append(node)
                continue
            buf.append(ch)
            pos += 1

        flush()
        if stop_on_close:
            errors.append("unclosed '{'")
        return nodes, pos

    def parse_arg(pos: int) -> Tuple[Optional[Tuple[Any, ...]], int]:
        pos = skip_ws(pos)
        start = pos
        while pos < n and text[pos] not in ",}" and not text[pos].isspace():
            pos += 1
        name = text[start:pos]
        if not name or not ARG_NAME_RE.fullmatch(name):
            errors.append(f"invalid ICU argument name {name!r} at index {start}")
        pos = skip_ws(pos)
        if pos >= n:
            errors.append(f"unclosed argument '{name}'")
            return None, pos
        if text[pos] == "}":
            return ("arg", name, "simple", None), pos + 1
        if text[pos] != ",":
            errors.append(f"expected ',' or '}}' after argument '{name}' at index {pos}")
            while pos < n and text[pos] != "}":
                pos += 1
            return None, min(pos + 1, n)

        pos = skip_ws(pos + 1)
        tstart = pos
        while pos < n and text[pos] not in ",}" and not text[pos].isspace():
            pos += 1
        arg_type = text[tstart:pos]
        pos = skip_ws(pos)

        if arg_type in ("number", "date", "time"):
            style: Optional[str] = None
            if pos < n and text[pos] == ",":
                pos = skip_ws(pos + 1)
                sstart = pos
                depth = 0
                while pos < n and (text[pos] != "}" or depth > 0):
                    if text[pos] == "{":
                        depth += 1
                    elif text[pos] == "}":
                        depth -= 1
                    pos += 1
                style = text[sstart:pos].strip()
            if pos >= n or text[pos] != "}":
                errors.append(f"unclosed {arg_type} argument '{name}'")
                return None, pos
            return ("arg", name, arg_type, style), pos + 1

        if arg_type in ("plural", "select", "selectordinal"):
            if pos >= n or text[pos] != ",":
                errors.append(f"expected ',' after '{arg_type}' for '{name}'")
                return None, pos
            pos = skip_ws(pos + 1)
            is_plural = arg_type in ("plural", "selectordinal")
            if is_plural and text.startswith("offset:", pos):
                pos += 7
                ostart = pos
                while pos < n and (text[pos].isdigit() or (pos == ostart and text[pos] == "-")):
                    pos += 1
                if ostart == pos:
                    errors.append(f"invalid plural offset for '{name}'")
                pos = skip_ws(pos)

            options: Dict[str, List[Tuple[Any, ...]]] = {}
            while pos < n and text[pos] != "}":
                sstart = pos
                while pos < n and not text[pos].isspace() and text[pos] not in "{}":
                    pos += 1
                sel = text[sstart:pos]
                if not sel:
                    errors.append(f"missing selector in {arg_type} '{name}' at index {pos}")
                    break
                if is_plural and sel not in PLURAL_CATEGORIES and not re.fullmatch(r"=[0-9]+", sel):
                    errors.append(f"invalid {arg_type} selector {sel!r} in '{name}'")
                if sel in options:
                    errors.append(f"duplicate selector {sel!r} in {arg_type} '{name}'")
                pos = skip_ws(pos)
                if pos >= n or text[pos] != "{":
                    errors.append(f"expected '{{' for selector {sel!r} in {arg_type} '{name}'")
                    break
                branch_nodes, pos = parse_msg(pos + 1, True, is_plural)
                options[sel] = branch_nodes
                pos = skip_ws(pos)

            if "other" not in options:
                errors.append(f"missing 'other' branch in {arg_type} '{name}'")
            if pos >= n or text[pos] != "}":
                errors.append(f"unclosed {arg_type} '{name}'")
                return ("arg", name, arg_type, options), pos
            return ("arg", name, arg_type, options), pos + 1

        errors.append(f"unsupported ICU type {arg_type!r} in '{name}'")
        while pos < n and text[pos] != "}":
            pos += 1
        return None, min(pos + 1, n)

    ast, _ = parse_msg(0, False, False)
    return ast, errors


def collect_icu_info(nodes: List[Tuple[Any, ...]]) -> Tuple[Dict[str, Set[str]], Dict[str, Set[str]]]:
    """Collect normalized argument kinds and select option sets across an ICU AST."""
    args: Dict[str, Set[str]] = {}
    select_options: Dict[str, Set[str]] = {}

    def walk(items: List[Tuple[Any, ...]]) -> None:
        for node in items:
            if node[0] != "arg":
                continue
            _, name, kind, detail = node
            norm = "plural" if kind in ("plural", "selectordinal") else ("select" if kind == "select" else "value")
            args.setdefault(name, set()).add(norm)
            if isinstance(detail, dict):
                if kind == "select":
                    select_options.setdefault(name, set()).update(detail.keys())
                for branch in detail.values():
                    walk(branch)

    walk(nodes)
    return args, select_options


def optional_args_for_path(path: str) -> Dict[str, Tuple[str, Optional[Set[str]]]]:
    """Return documented optional ICU arguments for a given dotted key path."""
    rules: Dict[str, Tuple[str, Optional[Set[str]]]] = {}
    for prefix, entries in OPTIONAL_PREFIX_ARGS.items():
        if path.startswith(prefix):
            rules.update(entries)
    if path in OPTIONAL_EXACT_ARGS:
        rules.update(OPTIONAL_EXACT_ARGS[path])
    return rules


def validate_icu_contracts(
    path: str,
    base_nodes: List[Tuple[Any, ...]],
    tgt_nodes: List[Tuple[Any, ...]],
) -> List[str]:
    """Validate required and optional ICU placeholder contracts between template and target."""
    problems: List[str] = []
    base_args, base_selects = collect_icu_info(base_nodes)
    tgt_args, tgt_selects = collect_icu_info(tgt_nodes)
    optional = optional_args_for_path(path)

    for label, args, selects in (("template", base_args, base_selects), ("target", tgt_args, tgt_selects)):
        for name, (expected_kind, allowed_selectors) in optional.items():
            if name not in args:
                continue
            if args[name] != {expected_kind}:
                problems.append(
                    f"{path}: {label} optional arg '{name}' has kind {sorted(args[name])}, expected ['{expected_kind}']"
                )
            if allowed_selectors is not None and name in selects:
                invalid = sorted(selects[name] - allowed_selectors)
                if invalid:
                    problems.append(
                        f"{path}: {label} arg '{name}' has unsupported select option(s) {invalid}"
                    )

    base_req = {k: v for k, v in base_args.items() if k not in optional}
    tgt_req = {k: v for k, v in tgt_args.items() if k not in optional}

    if path.startswith("notification.types."):
        # Notification formatter derives subjectCap from subject.
        if "subject" in base_req and "subject" not in tgt_req and tgt_args.get("subjectCap") == {"value"}:
            tgt_req = {**tgt_req, "subject": {"value"}}
        if "subject" in tgt_req and "subject" not in base_req and base_args.get("subjectCap") == {"value"}:
            base_req = {**base_req, "subject": {"value"}}

    missing = sorted(set(base_req) - set(tgt_req))
    extra = sorted(set(tgt_req) - set(base_req))
    if missing or extra:
        parts = []
        if missing:
            parts.append(f"missing {missing}")
        if extra:
            parts.append(f"unexpected {extra}")
        problems.append(f"{path}: ICU placeholder mismatch ({', '.join(parts)})")

    for name in sorted(set(base_req) & set(tgt_req)):
        if base_req[name] != tgt_req[name]:
            problems.append(
                f"{path}: ICU arg '{name}' uses {sorted(tgt_req[name])}, expected {sorted(base_req[name])}"
            )

    return problems


# --------- Case-preserving HTML & component tag validation ----------
def parse_attrs(raw: str) -> Dict[str, str]:
    """Parse HTML/component tag attributes preserving exact values."""
    attrs: Dict[str, str] = {}
    for match in ATTR_RE.finditer(raw):
        key = match.group(1).lower()
        val = next((g for g in match.groups()[1:] if g is not None), "")
        attrs[key] = val
    return attrs


def scan_tags(text: str) -> Tuple[List[Tuple[bool, str, Dict[str, str], bool]], List[str]]:
    """Scan tags case-sensitively while respecting single/double quoted attribute values."""
    tags: List[Tuple[bool, str, Dict[str, str], bool]] = []
    errors: List[str] = []
    n = len(text)
    i = 0

    while i < n:
        if text[i] != "<":
            i += 1
            continue
        if i + 1 >= n or (text[i + 1] != "/" and not text[i + 1].isalpha()):
            i += 1
            continue

        closing = text[i + 1] == "/"
        name_start = i + (2 if closing else 1)
        m = TAG_NAME_RE.match(text, name_start)
        if not m:
            i += 1
            continue
        name = m.group(0)
        j = m.end()
        quote: Optional[str] = None
        while j < n:
            ch = text[j]
            if quote is not None:
                if ch == quote:
                    quote = None
            elif ch in ("'", '"'):
                quote = ch
            elif ch == ">":
                break
            j += 1

        if j >= n or text[j] != ">":
            errors.append(f"unclosed tag '<{('/' if closing else '')}{name}...'")
            break

        raw_inner = text[m.end():j].strip()
        self_closing = False
        if not closing and raw_inner.endswith("/"):
            self_closing = True
            raw_inner = raw_inner[:-1].strip()

        attrs = {} if closing else parse_attrs(raw_inner)
        tags.append((closing, name, attrs, self_closing))
        i = j + 1

    return tags, errors


def collect_levels(nodes: List[Tuple[Any, ...]]) -> List[str]:
    """Reconstruct each ICU message level/branch as a flat string for tag balancing."""
    levels: List[str] = []

    def walk(items: List[Tuple[Any, ...]]) -> None:
        buf: List[str] = []
        for node in items:
            if node[0] == "text":
                buf.append(node[1])
            elif node[0] == "arg":
                _, name, _, detail = node
                if isinstance(detail, dict):
                    buf.append("\uFFFC")
                    for branch in detail.values():
                        walk(branch)
                else:
                    buf.append(f"{{{name}}}")
        levels.append("".join(buf))

    walk(nodes)
    return levels


def analyze_inline_tags(nodes: List[Tuple[Any, ...]]) -> Tuple[
    Set[str],
    Counter,
    List[str],
]:
    """Validate per-branch tag balance and extract component tags and functional links."""
    component_tags: Set[str] = set()
    links: Counter = Counter()
    errors: List[str] = []

    for level in collect_levels(nodes):
        tags, scan_errors = scan_tags(level)
        errors.extend(scan_errors)
        stack: List[str] = []

        for closing, name, attrs, self_closing in tags:
            lname = name.lower()
            if lname in DISALLOWED_HTML_TAGS:
                errors.append(f"disallowed HTML tag <{('/' if closing else '')}{name}>")
                continue
            if lname in ALLOWED_HTML_TAGS and name != lname:
                errors.append(f"HTML tag <{('/' if closing else '')}{name}> must be lowercase")

            if closing:
                if not stack or stack[-1] != name:
                    errors.append(f"unexpected closing tag </{name}>")
                else:
                    stack.pop()
                continue

            is_void = lname in VOID_HTML_TAGS
            if not is_void and not self_closing:
                stack.append(name)

            if lname in LINK_TAGS:
                sig = tuple((k, attrs[k]) for k in LINK_FUNCTIONAL_ATTRS if k in attrs)
                links[sig] += 1
            elif lname not in EDITORIAL_HTML_TAGS:
                component_tags.add(name)

        if stack:
            errors.append(f"unclosed tag(s) {stack}")

    return component_tags, links, errors


def strict_editorial_tokens(nodes: List[Tuple[Any, ...]]) -> List[Tuple[str, str, Tuple[Tuple[str, str], ...]]]:
    """Extract ordered editorial HTML tokens across levels (used only in --strict-html mode)."""
    tokens: List[Tuple[str, str, Tuple[Tuple[str, str], ...]]] = []
    for level in collect_levels(nodes):
        tags, _ = scan_tags(level)
        for closing, name, attrs, self_closing in tags:
            lname = name.lower()
            if lname not in EDITORIAL_HTML_TAGS:
                continue
            if closing:
                tokens.append(("end", lname, ()))
            else:
                filtered = tuple(sorted((k, v) for k, v in attrs.items() if k not in IGNORED_HTML_ATTRS))
                tok_type = "self" if (lname in VOID_HTML_TAGS or self_closing) else "start"
                tokens.append((tok_type, lname, filtered))
    return tokens


# --------- Structure comparison ----------
def is_primitive(v: Any) -> bool:
    return isinstance(v, (str, int, float, bool)) or v is None


def diff_keys(base: Any, target: Any, path: str = "") -> Tuple[List[str], List[str]]:
    """Return (missing_paths, extra_paths) with dot-separated hierarchy."""
    missing: List[str] = []
    extra: List[str] = []
    if is_primitive(base):
        return missing, extra
    if isinstance(base, list):
        if not isinstance(target, list):
            missing.append(path or "<root> (array expected)")
        return missing, extra
    if not isinstance(base, dict):
        return missing, extra
    if not isinstance(target, dict):
        missing.append(path or "<root> (object expected)")
        return missing, extra
    for k in base.keys():
        sub = f"{path}.{k}" if path else k
        if k not in target:
            missing.append(sub)
            continue
        m, e = diff_keys(base[k], target[k], sub)
        missing.extend(m)
        extra.extend(e)
    for k in target.keys():
        if k not in base:
            sub = f"{path}.{k}" if path else k
            extra.append(sub)
    return missing, extra


# --------- Inline & ICU comparison ----------
def compare_inline_format(base: Any, target: Any, strict_html: bool = False) -> List[str]:
    """Compare ICU schemas, rich tags, functional links, empty strings, and line breaks."""
    problems: List[str] = []

    def walk(b: Any, t: Any, path: str) -> None:
        if isinstance(b, str):
            if not isinstance(t, str):
                problems.append(f"{path}: type mismatch (template is string, target not string)")
                return
            if b.strip() and not t.strip():
                problems.append(f"{path}: empty translation for non-empty template")
                return

            b_nodes, b_icu_errs = parse_icu(b)
            t_nodes, t_icu_errs = parse_icu(t)
            for err in b_icu_errs:
                problems.append(f"{path}: template ICU syntax error: {err}")
            for err in t_icu_errs:
                problems.append(f"{path}: target ICU syntax error: {err}")

            if not b_icu_errs and not t_icu_errs:
                problems.extend(validate_icu_contracts(path, b_nodes, t_nodes))

            b_comp, b_links, b_tag_errs = analyze_inline_tags(b_nodes)
            t_comp, t_links, t_tag_errs = analyze_inline_tags(t_nodes)
            for err in b_tag_errs:
                problems.append(f"{path}: template tag error: {err}")
            for err in t_tag_errs:
                problems.append(f"{path}: target tag error: {err}")

            if not b_tag_errs and not t_tag_errs:
                if b_comp != t_comp:
                    problems.append(
                        f"{path}: component tag mismatch (template={sorted(b_comp)}, target={sorted(t_comp)})"
                    )
                if b_links != t_links:
                    problems.append(
                        f"{path}: link attribute/count mismatch (template={dict(b_links)}, target={dict(t_links)})"
                    )
                if strict_html:
                    b_ed = strict_editorial_tokens(b_nodes)
                    t_ed = strict_editorial_tokens(t_nodes)
                    if b_ed != t_ed:
                        problems.append(
                            f"{path}: editorial HTML mismatch\n  template tokens={b_ed}\n  target tokens  ={t_ed}"
                        )

            if b.count("\n") != t.count("\n"):
                problems.append(
                    f"{path}: newline count differs -> template {b.count(chr(10))} target {t.count(chr(10))}"
                )
        elif isinstance(b, dict):
            if not isinstance(t, dict):
                problems.append(f"{path}: type mismatch (template is object, target not object)")
                return
            for k in b.keys():
                sub = f"{path}.{k}" if path else k
                if k in t:
                    walk(b[k], t[k], sub)
        elif isinstance(b, list):
            if not isinstance(t, list):
                problems.append(f"{path}: type mismatch (template is array, target not array)")
                return
            if len(b) > 0 and len(t) > 0:
                walk(b[0], t[0], f"{path}[0]")

    walk(base, target, "")
    return problems


# --------- Line number location (approximate) ----------
def find_key_line(source_text: str, key_path: str) -> Optional[int]:
    """Find keys in path sequentially in original JSON text, return 1-based line number."""
    keys = key_path.split(".")
    pos = 0
    for k in keys:
        m = re.search(r'"' + re.escape(k) + r'"\s*:', source_text[pos:])
        if not m:
            m2 = re.search(r'"' + re.escape(k) + r'"', source_text[pos:])
            if not m2:
                return None
            pos += m2.start()
        else:
            pos += m.start()
    return source_text.count("\n", 0, pos) + 1


# --------- Rebuild from template (preserve target values, reorder & fill gaps) ----------
def build_ordered_from_template(template: Any, target: Any) -> Any:
    """Return new object with same structure and key order as template."""
    if is_primitive(template):
        return target if is_primitive(target) else (template if template is not None else "")
    if isinstance(template, list):
        if isinstance(target, list):
            return target
        if len(template) == 0:
            return []
        return [build_ordered_from_template(template[0], target[0] if isinstance(target, list) and len(target) > 0 else {})]
    out: Dict[str, Any] = {}
    if not isinstance(target, dict):
        target = {}
    for k, v in template.items():
        if k in target:
            out[k] = build_ordered_from_template(v, target[k])
        elif is_primitive(v):
            out[k] = ""
        elif isinstance(v, list):
            out[k] = []
        else:
            out[k] = build_ordered_from_template(v, {})
    return out


# --------- File loading and processing ----------
def load_file(path: str) -> Tuple[Any, str]:
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()
    data = json.loads(text)
    return data, text


def find_locale_files(template_path: str) -> List[str]:
    """Find all target locale JSON files in template's directory."""
    template_path_obj = Path(template_path)
    directory = template_path_obj.parent
    template_name = template_path_obj.name

    locale_files = []
    for file in directory.glob("*.json"):
        if file.name != template_name and file.name != "types.json" and not file.name.endswith(".fixed.json"):
            locale_files.append(str(file))

    return sorted(locale_files)


def process_single_target(
    template_data: Any,
    template_text: str,
    template_path: str,
    target_path: str,
    fix: bool,
    report_path: Optional[str],
    strict_html: bool = False,
) -> bool:
    """Process a single target file. Returns True if all checks passed."""
    try:
        tgt, tgt_text = load_file(target_path)
    except Exception as e:
        print(f"❌ Error loading {target_path}: {e}")
        return False

    missing, extra = diff_keys(template_data, tgt)
    inline_problems = compare_inline_format(template_data, tgt, strict_html=strict_html)

    report_lines: List[str] = []
    report_lines.append(f"Template: {template_path}")
    report_lines.append(f"Target: {target_path}")
    report_lines.append("")
    report_lines.append("=== Key structure ===")

    all_passed = True

    if missing:
        all_passed = False
        report_lines.append("Missing keys:")
        for k in missing:
            ln = find_key_line(template_text, k) or -1
            report_lines.append(f"  - {k}  (template line {ln})")
    else:
        report_lines.append("No missing keys ✅")

    if extra:
        all_passed = False
        report_lines.append("Extra keys in target:")
        for k in extra:
            ln = find_key_line(tgt_text, k) or -1
            report_lines.append(f"  - {k}  (target line {ln})")
    else:
        report_lines.append("No extra keys ✅")

    report_lines.append("")
    report_lines.append("=== ICU & Inline format ===")
    if inline_problems:
        all_passed = False
        report_lines.append("Found format problems:")
        for p in inline_problems:
            try_path = p.split(":")[0]
            pathline = find_key_line(template_text, try_path) or "-"
            report_lines.append(f"  - {p}  (template line {pathline})")
    else:
        report_lines.append("No ICU or inline format problems ✅")

    report = "\n".join(report_lines)
    print("\n" + "=" * 80)
    print(report)

    if report_path:
        with open(report_path, "w", encoding="utf-8") as f:
            f.write(report)
        print(f"Report written to {report_path}")

    if fix:
        fixed = build_ordered_from_template(template_data, tgt)
        out_path = target_path + ".fixed.json"
        with open(out_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(fixed, f, ensure_ascii=False, indent=2)
            f.write("\n")
        print(f"Fixed file written to {out_path}")

    return all_passed


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="i18n structure, ICU MessageFormat & inline-format checker and order-fixer",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  Single file mode:
    python schema.py --template zh-CN.json --target en-US.json
    python schema.py --template zh-CN.json --target en-US.json --fix --report report.txt

  Batch mode (check all locale files in same directory):
    python schema.py --template zh-CN.json --batch
    python schema.py --template zh-CN.json --batch --strict-html
        """,
    )
    parser.add_argument("--template", required=True, help="template JSON file (e.g. zh-CN.json)")
    parser.add_argument("--target", help="target JSON file to check/fix (e.g. en-US.json)")
    parser.add_argument(
        "--batch",
        action="store_true",
        help="batch mode: check all JSON files in template's directory (excluding template itself)",
    )
    parser.add_argument(
        "--fix",
        action="store_true",
        help="write fixed target file(s) with keys ordered like template",
    )
    parser.add_argument(
        "--strict-html",
        action="store_true",
        help="also enforce exact editorial HTML tag/attribute sequence match",
    )
    parser.add_argument("--report", help="write textual report to this path (single file mode)")
    parser.add_argument("--report-dir", help="write reports to this directory (batch mode)")
    args = parser.parse_args(argv)

    try:
        tpl, tpl_text = load_file(args.template)
    except Exception as e:
        print(f"❌ Error loading template {args.template}: {e}")
        return 1

    if args.batch:
        locale_files = find_locale_files(args.template)
        if not locale_files:
            print(f"⚠️  No other locale files found in {Path(args.template).parent}")
            return 0

        print(f"📦 Batch mode: found {len(locale_files)} locale file(s) to check")
        print(f"Template: {args.template}")
        print("Targets:")
        for f in locale_files:
            print(f"  - {f}")

        report_dir = None
        if args.report_dir:
            report_dir = Path(args.report_dir)
            report_dir.mkdir(parents=True, exist_ok=True)

        all_passed = True
        for target_file in locale_files:
            target_name = Path(target_file).stem
            report_path = str(report_dir / f"{target_name}_report.txt") if report_dir else None
            passed = process_single_target(
                tpl,
                tpl_text,
                args.template,
                target_file,
                args.fix,
                report_path,
                strict_html=args.strict_html,
            )
            all_passed = all_passed and passed

        print("\n" + "=" * 80)
        if all_passed:
            print("✅ All locale files passed validation!")
        else:
            print("❌ Some locale files have issues. Check reports above.")

        return 0 if all_passed else 1

    if not args.target:
        print("❌ Error: --target is required in single file mode (or use --batch)")
        return 1

    passed = process_single_target(
        tpl,
        tpl_text,
        args.template,
        args.target,
        args.fix,
        args.report,
        strict_html=args.strict_html,
    )
    return 0 if passed else 1


if __name__ == "__main__":
    exit(main())
