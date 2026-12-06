# Vox formatting rules

The formatter is implemented in `src/features/format.ts` and exposed as
`textDocument/formatting` (whole file) and `textDocument/rangeFormatting` (selection).
It is **idempotent**: formatting a formatted file produces the same text. That is guaranteed
by re-running the pipeline on its own output until it reaches a fixed point (at most 4 passes).

## Indentation and spacing

- One indent level is 4 spaces by default (configurable, see options).
- Block bodies are indented one level per open brace.
- `case` / `default` bodies are indented one level under the label; a braced case body is
  indented by its own braces.
- Multi-line bracket groups are indented one level per open bracket, so nested calls nest.
- Tokens get canonical spacing (`a = b + c`, `f(x, y)`, `List<int>`, `a.b.c()`).
- A single space (or no space) around `<`, `>` and `?` is kept as written, because in Vox those
  characters are generics, comparison, nullable and ternary at the same time. Runs of whitespace
  there are normalised: a generic argument list (`List<int>`, `Dict<K, V>`) is joined tight, a
  comparison gets one space.
- Trailing whitespace is removed; tabs in existing files are normalised to spaces.

## Blank lines

- One blank line before and after a top-level `class` / `struct` / `interface` / `enum` /
  `namespace` / function / constructor.
- One blank line between function-like members of a class.
- Runs of blank lines inside a block collapse to one; leading/trailing blanks are dropped.
- A blank line directly after `{` or directly before `}` is removed: it is noise, not separation.

## Declaration headers

A header (function, constructor, class, enum, `signal`, `namespace`, `extern`, `using`) that the
author left broken across lines is joined back when the joined line fits in 80 columns:

```vox
public                       public void heal(int amount) {
void                     →       self.hp = self.hp + amount;
heal(int amount) {           }
```

- Modifiers (`public`, `static`, ...) count as part of the header.
- A break *inside* `(...)`/`[...]` is the author's bracket layout and is kept: once brackets are
  folded, the fold is theirs to keep.
- A header whose joined form exceeds 80 columns keeps the author's breaks.

## Line width

Widths are measured on the statement as a whole (indentation plus the statement on one line).

| Width | Behaviour |
| --- | --- |
| ≤ 80 (`forceOneLine`) | always joined onto one line |
| 81–120 (`maxWidth`) | the author's line breaks are kept exactly as written |
| > 120 | wrapped at the wrap rules' break points; a statement with nowhere to break is left long |

The 80 column threshold is configurable through `formatForceOneLine`, the hard limit through
`formatWidth`. `forceOneLine` never exceeds `maxWidth`.

## One statement per line

Two statements of the same scope never share a line:

```vox
void f() {
    a();
    b();
}
```

A nested single-line scope is fine, because each scope holds one statement:

```vox
void f() { if (a) { if (b) { c(); } } }
```

## Blocks

A block has exactly two legal shapes:

```vox
void heal(int amount) { self.hp = self.hp + amount; }

void heal(int amount) {
    self.hp = self.hp + amount;
}
```

- `{` always ends the header line and `}` always gets a line of its own.
- A block the author wrote expanded stays expanded.
- A hybrid block (body text on the `{` line, or `}` trailing a body line) is normalised: it is
  folded onto one line when it holds a single statement that fits in 80 columns, otherwise it is
  expanded. `{` on its own line (Allman style) is moved onto the header line.
- A single-line block that is too wide, or that holds more than one statement, is expanded one
  statement per line; nested inline blocks that then fit stay inline.

## Bracket groups

A `(...)` or `[...]` group that spans several lines is laid out vertically:

```vox
Debug.log(
    1
);

public void heal(
    int amount
) {
    self.hp = self.hp + amount;
}
```

Nothing follows the opening bracket on its line, nothing precedes the closing bracket on its
line, and the contents are indented one level per open bracket. Single-line groups are never
expanded just because they are short.

## Case bodies

```vox
switch (kind) {
    case 1:
        a();
        b();
    default: { c(); }
}
```

Members of a class the author wrote on one line, several `using` declarations on one line, and
statements inside a class body are all split one per line — a whole file pasted as a single line
is rebuilt into the normal layout.

## What is never touched

- Multi-line strings (`@"..."`) keep their bytes, including indentation.
- Lines covered by a multi-line comment keep their bytes.
- Statements containing a line comment or a multi-line string are never joined onto one line.
- Files inside the compiler installation (`Lib/Code`, the compiler root) are never formatted,
  even with format-on-save: the standard library that ships with the compiler stays untouched.

## Options

Server `initializationOptions`:

| Option | Default | Meaning |
| --- | --- | --- |
| `formatWidth` | `120` | hard line width |
| `formatForceOneLine` | `80` | statements at or below this width stay on one line |
| `formatIndentWidth` | `4` | indentation width in spaces |

The editor's `tabSize` from the formatting request is used when `formatIndentWidth` is not set.

```jsonc
{
  "stdlibPath": "D:\\VoxCompiler_2.1.0\\Lib\\Code",
  "formatWidth": 120,
  "formatForceOneLine": 80,
  "formatIndentWidth": 4
}
```

## Range formatting

Formatting a selection expands it to the statements that intersect the selected lines, formats
exactly those statements with the same rules and puts them back at their original indentation.
Everything outside the selection is left untouched.

## Known limitations

- Type annotations inside generic arguments are re-spaced only when the space around `<`/`>` is
  not already a single space (see the `<`/`>` note above).
- Multi-line string contents are preserved verbatim, so their inner indentation is not adjusted
  to the new indentation level.
- Blank lines *between* statements are kept as the author wrote them; a file whose every line
  break was destroyed cannot be restored to the "original" blank-line placement, because that
  information is gone.
