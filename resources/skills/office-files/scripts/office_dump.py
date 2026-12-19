"""Dump the text inside an Office file without opening it.

usage: python office_dump.py <file-or-glob> [...]

Prints, per paragraph: the text, how many runs it is split into, and every
non-ASCII character with its codepoint and name. Both matter: a line split into
many runs cannot be found by a string replace on the XML, and Greek files carry
Latin look-alikes (O Y K A I) that only the codepoint reveals.

Parsing is as lenient as the extension's own `read_file`, on purpose. The two
shipped components used to disagree on the same bytes: a part with undeclared
namespace prefixes, or one mismatched closing tag, made this script print
`ParseError` while `read_file` read the text out without complaint. It now tries
a strict parse, then a prefix-stripped parse, then the same regex text scan
`read_file` falls back to, and it says which one it used — so a failure here
means "the text is not in there", not "this parser is stricter than that one".
"""

import sys
import glob
import html
import re
import zipfile
import unicodedata
from xml.etree import ElementTree as ET

sys.stdout.reconfigure(encoding="utf-8")

ZIP_KIND = {".docx", ".docm", ".pptx", ".xlsx", ".xlsm"}
OLD_KIND = {".doc", ".xls", ".ppt"}

# Namespace declarations, and `prefix:` before a tag or attribute name. Stripping
# both turns a part whose prefixes are never declared into plain XML, which is
# what the local-name lookups below then read.
NS_DECL = re.compile(r"""\sxmlns(?::[\w.-]+)?\s*=\s*("[^"]*"|'[^']*')""")
PREFIXED = re.compile(r"(</?|[\s=\"'])([\w.-]+):(?=[\w.-])")
# Markup, so `PREFIXED` can be applied inside tags only. Run over the whole
# document it also ate text content: " 10:30" became " 30", " Note:x" became
# " x", " ID:7" became " 7" — output that looked normal and was wrong.
MARKUP = re.compile(r"<[^>]*>", re.S)


def strip_prefixes(text):
    """Drop namespace declarations and `prefix:` on tags and attributes, leaving
    the text between the tags untouched."""
    return MARKUP.sub(lambda m: PREFIXED.sub(r"\1", m.group(0)), NS_DECL.sub("", text))
# The last resort, and the same one `src/documents/zipXml.ts` uses: the contents
# of every `<...:t>` element, in document order. The local name has to be pinned
# to exactly `t` after an optional `prefix:` — a looser class also matches
# `<w:document xmlns:w="x">` and swallows the markup in between.
TEXT_ELEMENT = re.compile(r"<(?:[\w.-]+:)?t\b(?![\w.-])[^>]*>(.*?)</(?:[\w.-]+:)?t>", re.S)
SHEET_NAME = re.compile(
    r"<(?:[\w.-]+:)?sheet\b(?![\w.-])[^>]*?\sname\s*=\s*(\"([^\"]*)\"|'([^']*)')",
    re.S,
)


def non_ascii(joined, indent="    "):
    seen = {}
    for ch in joined:
        if ord(ch) >= 128:
            seen.setdefault(ch, unicodedata.name(ch, "?"))
    for ch, name in seen.items():
        print("%s%s U+%04X %s" % (indent, ch, ord(ch), name))


def parse_part(xml):
    """Parse one OOXML part, leniently. Returns (root, note): `note` is None when
    the strict parse worked, and otherwise the one-line reason it did not, so the
    caller can print it and the user knows the file is not well-formed. Raises
    the original ParseError only when no parse at all is possible.
    """
    try:
        return ET.fromstring(xml), None
    except ET.ParseError as strict:
        text = xml.decode("utf-8", "replace")
        try:
            return ET.fromstring(strip_prefixes(text)), (
                "namespaces were not usable (%s); read by local name" % strict
            )
        except ET.ParseError:
            raise strict


def local_name(tag):
    """The local name of an ElementTree tag: the part after the `}` of its
    `{namespace}` prefix, and the whole tag when it carries no namespace."""
    return tag.rsplit("}", 1)[-1]


def iter_local(root, local):
    """Every element whose local name is `local` — declared namespace, default
    namespace or no namespace at all all answer the same way."""
    for node in root.iter():
        if local_name(node.tag) == local:
            yield node


def texts_of(node):
    """The text under one element, in document order, with `br` as a newline."""
    parts = []
    for child in node.iter():
        name = local_name(child.tag)
        if name == "t":
            parts.append(child.text or "")
        elif name == "br":
            parts.append("\n")
    return parts


def dump_docx(path):
    with zipfile.ZipFile(path) as z:
        xml = z.read("word/document.xml")
    root, note = None, None
    try:
        root, note = parse_part(xml)
    except ET.ParseError as exc:
        # A part that will not parse at all: fall back to the regex text scan,
        # which is what the extension's reader does, and say so.
        print("LENIENT: not well-formed XML (%s); text pulled out by regex scan" % exc)
        for i, raw in enumerate(TEXT_ELEMENT.findall(xml.decode("utf-8", "replace"))):
            # A regex scan does not decode entities the way a real parser does, and
            # `zipXml.ts` decodes them, so this has to as well or the two readers
            # disagree on exactly the files where the fallback runs.
            joined = html.unescape(raw).strip()
            if joined:
                print("TEXT %d %r" % (i, joined))
                non_ascii(joined)
        return
    if note:
        print("LENIENT: " + note)
    for i, p in enumerate(iter_local(root, "p")):
        runs = [child.text or "" for child in iter_local(p, "t")]
        joined = "".join(runs)
        print("PARA %d runs=%d %r" % (i, len(runs), joined))
        if len(runs) > 1:
            print("      as runs: %r" % (runs,))
        non_ascii(joined)


def dump_pptx(path):
    with zipfile.ZipFile(path) as z:
        slides = sorted(
            n
            for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )
        for name in slides:
            print("SLIDE " + name)
            xml = z.read(name)
            try:
                root, note = parse_part(xml)
            except ET.ParseError as exc:
                print("  LENIENT: not well-formed XML (%s); text pulled out by regex scan" % exc)
                for raw in TEXT_ELEMENT.findall(xml.decode("utf-8", "replace")):
                    value = html.unescape(raw).strip()
                    if value:
                        print("  %r" % (value,))
                continue
            if note:
                print("  LENIENT: " + note)
            for p in iter_local(root, "p"):
                joined = "".join(texts_of(p))
                print("  %r" % (joined,))
                non_ascii(joined, "      ")


def dump_xlsx(path):
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        if "xl/workbook.xml" in names:
            xml = z.read("xl/workbook.xml")
            try:
                root, note = parse_part(xml)
            except ET.ParseError as exc:
                print("LENIENT: workbook.xml is not well-formed (%s); sheet names pulled by regex" % exc)
                found = [
                    html.unescape(m[1] or m[2] or "")
                    for m in SHEET_NAME.findall(xml.decode("utf-8", "replace"))
                ]
                print("SHEETS: " + ", ".join(found) if found else "SHEETS: (none found)")
                root, note = None, None
            if root is not None:
                if note:
                    print("LENIENT: " + note)
                print("SHEETS: " + ", ".join(node.get("name", "?") for node in iter_local(root, "sheet")))
        if "xl/sharedStrings.xml" in names:
            xml = z.read("xl/sharedStrings.xml")
            try:
                root, note = parse_part(xml)
            except ET.ParseError as exc:
                print("LENIENT: sharedStrings.xml is not well-formed (%s); strings pulled by regex" % exc)
                for i, raw in enumerate(TEXT_ELEMENT.findall(xml.decode("utf-8", "replace"))):
                    value = html.unescape(raw)
                    print("STRING %d %r" % (i, value))
                    non_ascii(value)
                root, note = None, None
            if root is not None:
                if note:
                    print("LENIENT: " + note)
                for i, si in enumerate(iter_local(root, "si")):
                    joined = "".join(t.text or "" for t in iter_local(si, "t"))
                    print("STRING %d %r" % (i, joined))
                    non_ascii(joined)
        else:
            print("(no sharedStrings.xml: inline strings, read the sheet parts)")


HANDLERS = {
    ".docx": dump_docx,
    ".docm": dump_docx,
    ".pptx": dump_pptx,
    ".xlsx": dump_xlsx,
    ".xlsm": dump_xlsx,
}


def main():
    if not sys.argv[1:]:
        print(__doc__)
        return 1
    found = []
    for arg in sys.argv[1:]:
        hits = glob.glob(arg)
        if not hits:
            print("NO MATCH " + arg)
        found.extend(hits)
    for path in found:
        low = path.lower()
        dot = low.rfind(".")
        ext = low[dot:] if dot > low.rfind("/") else ""
        print("=== " + path)
        if ext in HANDLERS:
            try:
                HANDLERS[ext](path)
            except Exception as exc:
                # The dumper could not read it either way; `read_file` is the
                # lenient reader, so the refusal names it instead of leaving the
                # user to wonder which of the two is wrong.
                print("ERROR %r — read_file may still read this file" % (exc,))
        elif ext in OLD_KIND:
            print("OLD BINARY FORMAT (%s): not a zip. open it in the app or convert it." % ext)
        else:
            print("not an Office file (%s)" % (ext or "no extension"))
        print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
