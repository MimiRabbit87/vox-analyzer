# Vox 2.1.0 — Grammar Specification

**Purpose.** A precise, implementation-ready grammar for an **error-tolerant recursive-descent
parser in TypeScript**, derived from the reference compiler's own parser source.

**Normative source of truth**

| Artifact | Path | Role |
|---|---|---|
| Parser | `I:\cpp_code\VoxlanguageCompiler-2.1.0\Compiler V1.7.0\Parser.h` (10 078 lines) | **NORMATIVE** for every production below |
| AST | `…\Compiler V1.7.0\AstNodes.h` | node shapes / semantic fields referenced by the parser |
| Tokens | `…\Compiler V1.7.0\token.h`, `tokenType.h` | token kinds and literal spellings |
| Lexer | `…\Compiler V1.7.0\lexer.h` | literals, comments, interpolation, keyword table |
| Errors | `…\Compiler V1.7.0\exception.h`, `variables.cpp` | `CompileError` shape + `EX_*` → exception-name table |
| Docs | `…\Documentation\us-en\` | secondary; see §10 for disagreements |
| Shipped CLI | `D:\VoxCompiler_2.1.0\vox.exe` (`-V` → `2.1.0`) | tertiary; behaviour probes in §11 |

Every production is annotated with the C++ function that implements it and its line range, e.g.
`→ parseClass() Parser.h:2430-2946`. **Line numbers refer to the file as read by line-based tools**
(they match `Select-String`/editor numbering; note `Get-Content` in PowerShell reports 9 747 lines
for the same file because of lone `\r` line breaks — do not trust that count).

**Status legend**

| Tag | Meaning |
|---|---|
| `NORM` | Implemented by `Parser.h` (V1.7.0). Accept and produce this. |
| `LEX` | Implemented in `lexer.h`. |
| `EXT` | Accepted by the shipped `vox.exe` 2.1.0 binary **but absent from `Parser.h` V1.7.0** — parse it for compatibility, mark the node as an extension. See §10. |
| `DOC` | Only documented; neither source nor binary supports it. |
| `CHK` | Parse-time semantic check inside the parser (it *throws*, so it is a diagnostic the LSP should reproduce). |

**Notation.** `'literal'` = exact terminal spelling. `X?` optional, `X*` zero or more, `X+` one or
more, `( )` grouping. `ε` = empty. Nonterminals are `PascalCase`. All whitespace/comments are
insignificant between tokens.

**Two facts that shape the whole design**

1. **The reference parser is not error tolerant.** It reports the *first* error by throwing
   `CompileError` (`exception.h:53-80`) and aborts. There is no panic-mode recovery, no error node,
   no multi-error collection. The LSP must add recovery; §9 gives the sync sets and messages.
2. **The reference parser is not context free.** It consults *pre-scanned symbol tables*
   (class names, interfaces, enums, enum members, namespace aliases, template params, signal
   signatures, function signatures) to decide whether `a.b` is namespace access, whether
   `Foo(bar)` is a constructor call, whether `when int` is a type guard, etc. A TypeScript port
   should treat these as *hints* and keep parsing when they are missing (cold start, mid-edit).

---

## Table of contents

1. [Lexical structure](#1-lexical-structure)
2. [Program structure (top level)](#2-program-structure-top-level)
3. [Types](#3-types)
4. [Declarations and parameters](#4-declarations-and-parameters)
5. [Class / struct / interface bodies](#5-class--struct--interface-bodies)
6. [Statements](#6-statements)
7. [Expressions](#7-expressions)
8. [Doc comments](#8-doc-comments)
9. [Error recovery and diagnostics](#9-error-recovery-and-diagnostics)
10. [Documentation / parser / binary discrepancies](#10-documentation--parser--binary-discrepancies)
11. [Appendices](#11-appendices)

---

## 1. Lexical structure

### 1.1 Input

* Source is read as raw bytes into a `std::string` and indexed byte-wise (`lexer.h:18-23`).
  Identifiers/strings are byte sequences; UTF-8 passes through unchanged for string and comment
  contents. A **UTF-8 BOM is an error** (the `EF` byte falls through to `lexer.h:582-586` →
  `NameException: name '<byte>' is not defined`). The TS lexer should strip a leading BOM.
* Line numbers are 1-based (`_line` starts at 1, `lexer.h:22`). Columns are **0-based** and
  computed as `_pos - _lastNewlinePos - 1` (`lexer.h:328-329`); a tab counts as **one** column for
  token positions but is expanded to 4 spaces when a source line is printed for a diagnostic
  (`lexer.h:49-53`, `Parser.h:10005-10011`). **Therefore do not derive LSP ranges from the
  compiler's caret columns**; compute ranges from token start/end offsets (the existing
  `src/lexer/token.ts` already stores `start`/`end` offsets — use them).

### 1.2 Whitespace and comments — `LEX`

```
Whitespace ::= ' ' | '\t' | '\r' | '\n'
Comment    ::= '//' <any until '\n'>
             | '/*' <any until '*/'>
             | '/-' <any until '-/'>        // documentation comment
```

`lexer.h:589-625`. Details that matter:

* **No nesting.** `/-` inside `/* */` does not open a doc comment and vice versa.
* **Unterminated block comments are silently tolerated**: `/*` (or `/-`) without a closer consumes
  to EOF with no diagnostic (`lexer.h:601-621`). Only strings report "unterminated".
* **Comments never reach the parser.** `TokenType::Comment` is declared in `tokenType.h:33` but
  `nextToken()` never returns it. The lexer simply skips them.
* Consequence: **the parser has no doc-comment attachment at all** (see §8). A language server must
  collect comments in a separate pass (`src/lexer/token.ts` already emits a `comment` trivia kind
  with `style`/`doc`/`body`).

### 1.3 Identifiers, keywords, reserved-word renaming — `LEX`

```
Identifier ::= (letter | '_') (letter | digit | '_')*
letter     ::= 'A'..'Z' | 'a'..'z'
```

`lexer.h:423-435`, ASCII-only (uses `isalpha`/`isalnum`).

**C++ reserved word renaming (crucial for navigation features).** After the keyword lookup, if the
text is *not* a Vox keyword but *is* a C++ reserved word, the lexer **rewrites the token value** by
appending `_vox`:

```cpp
TokenType type = keywordType(identifier);
if (type == TokenType::Identifier && isCxxReserved(identifier)){
    return Token(TokenType::Identifier, identifier + "_vox", _line, tokCol);
}
return Token(type, identifier, _line, tokCol);
```
— `lexer.h:429-434`

`isCxxReserved` (`lexer.h:143-162`) covers `alignas alignof and and_eq asm auto bitand bitor compl
concept consteval constexpr constinit const_cast co_await co_return co_yield decltype delete
dynamic_cast explicit export friend goto inline long mutable noexcept not not_eq nullptr operator
or or_eq register reinterpret_cast requires short signed sizeof static_assert static_cast
thread_local throw typeid typedef union unsigned volatile wchar_t xor xor_eq char8_t char16_t
char32_t NULL EOF`.

So in Vox source, `int long = 1;` lexes as identifier **`long_vox`**. The parser, AST and generated
C++ all use `long_vox`; only the source text says `long`. **The LSP must keep the original source
spelling** for hover/goto-def/rename (store `text` separately from `value`, as `src/lexer/token.ts`
does). Note `friend` is in the reserved list *and* a Vox keyword, so it is unaffected.

**Keywords (exact set, `lexer.h:66-137`)** — anything else is an `Identifier`:

```
int string bool char void any
int8 int16 int32 int64 uint8 uint16 uint32 uint64 byte float double
return const ref raise modify
struct template typename class new self super static override
interface abstract public private protected
for if else while do foreach in is typeof enum
namespace extern
List Dict FinalList FinalDict
try catch finally break continue switch case default with signal
CanAppend Append other friend
true false null
using
```

**Words that are *not* keywords** (they are identifiers and must be parsed contextually):

| Word | Where it is contextual |
|---|---|
| `when` | `switch` guard: `case 1 when x > 2:`; list-comprehension guard (`EXT`). `Parser.h:3498` compares `current().value == "when"` |
| `self`, `super`, `other` | Actually *are* keywords (`KwSelf`, `KwSuper`, `KwOther`). The `token.value == "self"` branches in `parsePrimary` (`Parser.h:4205-4228`) are dead code because the lexer already produced `KwSelf`/`KwSuper`/`KwOther`; the live paths are `Parser.h:4231-4259`. |
| `put`, `get`, `set` | plain identifiers |
| `as` | plain identifier → no `using … as …` form exists (§2.2) |
| `async`, `await`, `tuple`, `weak`, `reactive` | plain identifiers in V1.7.0; `async`/`await`/`tuple` are real syntax in the shipped 2.1.0 binary (`EXT`, §10) |

### 1.4 Numeric literals — `LEX`

`lexer.h:335-422`

```
Number       ::= HexInt | BinInt | OctInt | DecInt
HexInt       ::= '0' ('x'|'X') hexdigit+
BinInt       ::= '0' ('b'|'B') ('0'|'1')+
OctInt       ::= '0' ('o'|'O') ('0'..'7')+
DecInt       ::= digit+
FloatLiteral ::= digit+ '.' digit+ Exponent? ('f'|'F')?
               | digit+ Exponent ('f'|'F')?
Exponent     ::= ('e'|'E') ('+'|'-')? digit+
```

* No digit separators: `1_000` lexes as `Number(1)` then `Identifier(_000)`.
* No leading-dot floats: `.5` lexes as `Dot` + `Number(5)`.
* `1.` lexes as `Number(1)` then `Dot` → the parser then reports
  `Expected identifier after '.'`. (`Parser.h:4062`)
* Only `f`/`F` suffix; integer suffixes (`10u`, `10L`) are not consumed (→ `Number` + `Identifier`).
* `Number` value is kept as the raw text; the parser converts with `std::stoll(value, nullptr, 0)`
  (`Parser.h:4171-4173`), so `0x`, `0b`, `0o` are honoured. `FloatLiteral` keeps text, strips a
  trailing `f`/`F` and records `isFloat32 = true` (`Parser.h:4175-4185`).

### 1.5 String and character literals — `LEX`

```
StringLiteral ::= '"' (escape | <any char except '"'>)* '"'     // may span lines
RawString     ::= '@"' ( '""' | <any char except '"'> )* '"'          // "" is the only escape
CharLiteral   ::= "'" (escape | <any char except "'">)* "'"
```

`lexer.h:488-530`, `lexer.h:451-476`.

* Escapes (`decodeEscape`, `lexer.h:164-206`): `\n \t \r \a \b \f \v \0 \\ \" \'` and `\xHH`
  (1+ hex digits). **An unknown escape yields the escaped character** (`\q` → `q`); `\x` with no
  digits yields `x`.
* Raw strings (`@"..."`): backslashes are literal, `""` produces one `"`, newlines allowed
  (line counter is advanced).
* Char literals: no unterminated-literal diagnostic (`lexer.h:528`); multi-char `'ab'` is accepted
  and the parser keeps only `value[0]` (`Parser.h:4334-4338`); an empty `''` raises
  `ValueException: Empty char literal`.
* Unterminated string / raw string / interpolated string raise
  `SyntaxException: unterminated <kind> string (missing closing '"')` with caret hint
  `add closing '"' here` (`lexer.h:208-215`).

**Interpolated strings** (`$"…"`, `$@"…"`, `@$"…"`) — `lexer.h:217-319`, `437-486`:

```
InterpString ::= '$' '"' part* '"'
RawInterp    ::= ('$' '@' | '@' '$') '"' part* '"'
part         ::= text | '{' expr '}' | '{{' | '}}'
```

The lexer **desugars** an interpolated string into a `+`-concatenation token stream:

```
$"a{x}b"   ==>   StringLiteral("a") Plus (tokens of x) Plus StringLiteral("b")
$""        ==>   StringLiteral("")
```

* `{{` → literal `{`, `}}` → literal `}` (`lexer.h:244-280`).
* The expression part is scanned **by brace depth only**; string quoting is *not* honoured inside
  `{}`, so `$"{ "a" }"` works but `$"{ "{" }"` mis-nests. Nested braces are counted.
* Every synthesized token (including the expression's tokens) is stamped with the **string's**
  start line/col (`strLine`, `strCol`), so positions inside the interpolation are lost. The TS
  lexer in `src/lexer/token.ts` improves on this by recording `parts` with source ranges — keep
  that, and report diagnostics inside `{…}` using the part range.
* Newlines are allowed inside interpolated strings (line counter advances).

### 1.6 Operators and punctuation — `LEX`

Maximal munch over two-character sequences first (`lexer.h:532-552`), then single characters
(`lexer.h:554-586`).

```
++ += -- -= *= /= %= <= >= == => -> != << >> ?? && || & | ^ ~ ! ? @
( ) { } [ ] = ; , . : + - * / % < >
```

**Absent operators** (important negative tests): `::`, `**`, `**=`, `&=`, `|=`, `^=`, `<<=`, `>>=`,
`->*`, `?.`, `?:` (as one token), `=>`-vs-`=` are distinct, `!==`, `#`, `\`, `$` (outside string
prefixes), backtick.

Consequences for the LSP:

* `::` lexes as `Colon Colon`. **Vox source never uses `::`** — qualification is `.` — but the
  *compiler's internal* type strings use `::` (`vox_mod_Code_math::PI`). Diagnostics that echo
  internal names to users will look wrong; map `::` → `.` before showing them.
* `$` alone (not followed by `"`, `@"`, `$@"`) falls through to the unknown-character error.
* `#` (no preprocessor) → `NameException: name '#' is not defined`.
* Any unknown character → `NameException: name '<c>' is not defined` (`lexer.h:582-586`).

### 1.7 Token kinds

Mapping of `TokenType` (`tokenType.h`) to literal spelling, `tokenTypeName()` (`token.h:10-138`),
and the corresponding `TokenKind` member in this repo's `src/lexer/token.ts`.

| Spelling | `TokenType` | `TokenKind` (TS) | Notes |
|---|---|---|---|
| — | `Number` | `Number` | integer literal text (kept raw) |
| — | `FloatLiteral` | `Float` | float text, optional `f` suffix |
| — | `StringLiteral` | `String` | decoded value |
| — | `CharLiteral` | `Char` | decoded value, `value[0]` used |
| — | `Identifier` | `Identifier` | C++-reserved words become `name_vox` |
| — | `END` | `EndOfFile` | `tokenTypeName` = `"end of file"`; always the last token |
| — | `Comment` | `Comment` | **never produced by `lexer.h`**; TS lexer emits it as trivia |
| — | `InterpolatedString` | `InterpolatedString` | TS-only; `lexer.h` desugars to `+` |
| `+` | `Plus` | `Plus` | |
| `++` | `PlusPlus` | `PlusPlus` | postfix only, no prefix `++` |
| `+=` | `PlusEqual` | `PlusEqual` | |
| `-` | `Sub` | `Sub` | also unary minus, and negative enum value |
| `--` | `SubSub` | `SubSub` | postfix only |
| `-=` | `SubEqual` | `SubEqual` | |
| `*` | `Mul` | `Mul` | also variadic marker & kw-only marker |
| `*=` | `MulEqual` | `MulEqual` | |
| `/` | `Div` | `Div` | also positional-only marker in params |
| `/=` | `DivEqual` | `DivEqual` | |
| `%` | `Mod` | `Mod` | |
| `%=` | `ModEqual` | `ModEqual` | |
| `<` | `Less` | `Less` | comparison **and** generic-argument opener |
| `>` | `Greater` | `Greater` | |
| `<=` | `LessEqual` | `LessEqual` | |
| `>=` | `GreaterEqual` | `GreaterEqual` | |
| `==` | `EqualEqual` | `EqualEqual` | |
| `!=` | `NotEqual` | `NotEqual` | |
| `&` | `Amp` | `Amp` | bitwise AND **and** `ref` marker in params/constraints |
| `&&` | `AmpAmp` | `AmpAmp` | |
| `\|` | `Pipe` | `Pipe` | bitwise OR |
| `\|\|` | `PipePipe` | `PipePipe` | |
| `^` | `Caret` | `Caret` | |
| `~` | `Tilde` | `Tilde` | unary bitwise NOT |
| `<<` | `Shl` | `Shl` | |
| `>>` | `Shr` | `Shr` | **must be splittable into `>` `>`** for nested generics |
| `!` | `Bang` | `Bang` | |
| `?` | `Question` | `Question` | ternary **and** nullable-type suffix |
| `@` | `At` | `At` | attributes, `@"raw"`, `@$"raw interp"` |
| `(` | `LParen` | `LParen` | |
| `)` | `RParen` | `RParen` | |
| `{` | `LBrace` | `LBrace` | |
| `}` | `RBrace` | `RBrace` | |
| `[` | `LBracket` | `LBracket` | |
| `]` | `RBracket` | `RBracket` | |
| `=` | `Equal` | `Equal` | |
| `;` | `Semicolon` | `Semicolon` | |
| `,` | `Comma` | `Comma` | |
| `.` | `Dot` | `Dot` | member access, module path, enum member |
| `:` | `Colon` | `Colon` | case label, dict literal, signal subscription, ternary |
| `=>` | `Arrow` | `Arrow` | lambda |
| `->` | `ArrowRight` | `ArrowRight` | constraint `T name -> Cls[..]` |
| `??` | `NullCoalescing` | `NullCoalescing` | |
| `using` | `Using` | `Using` | |
| `int` | `KwInt` | `KwInt` | |
| `string` | `KwString` | `KwString` | |
| `bool` | `KwBool` | `KwBool` | |
| `char` | `KwChar` | `KwChar` | |
| `void` | `KwVoid` | `KwVoid` | a *type*, allowed as return/param type |
| `any` | `KwAny` | `KwAny` | |
| `int8` `int16` `int32` `int64` | `KwInt8`…`KwInt64` | same | |
| `uint8` `uint16` `uint32` `uint64` | `KwUInt8`…`KwUInt64` | same | |
| `byte` | `KwByte` | `KwByte` | |
| `float` `double` | `KwFloat` `KwDouble` | same | |
| `const` | `KwConst` | `KwConst` | var modifier, field modifier, method modifier, param modifier |
| `ref` | `KwRef` | `KwRef` | param/call-site/declaration modifier; `&` is a synonym in params |
| `raise` | `KwRaise` | `KwRaise` | |
| `modify` | `KwModify` | `KwModify` | function prefix / decorator requirement |
| `return` | `KwReturn` | `KwReturn` | |
| `struct` | `KwStruct` | `KwStruct` | |
| `template` | `KwTemplate` | `KwTemplate` | |
| `typename` | `KwTypename` | `KwTypename` | only inside `template<…>` |
| `class` | `KwClass` | `KwClass` | |
| `new` | `KwNew` | `KwNew` | |
| `self` | `KwSelf` | `KwSelf` | implicit receiver; also return type in methods |
| `super` | `KwSuper` | `KwSuper` | |
| `static` | `KwStatic` | `KwStatic` | |
| `override` | `KwOverride` | `KwOverride` | |
| `abstract` | `KwAbstract` | `KwAbstract` | class prefix **and** method modifier |
| `public` `private` `protected` | `KwPublic` `KwPrivate` `KwProtected` | same | |
| `interface` | `KwInterface` | `KwInterface` | |
| `enum` | `KwEnum` | `KwEnum` | |
| `for` | `KwFor` | `KwFor` | |
| `if` | `KwIf` | `KwIf` | |
| `else` | `KwElse` | `KwElse` | |
| `while` | `KwWhile` | `KwWhile` | |
| `do` | `KwDo` | `KwDo` | |
| `foreach` | `KwForeach` | `KwForeach` | |
| `in` | `KwIn` | `KwIn` | |
| `is` | `KwIs` | `KwIs` | |
| `typeof` | `KwTypeof` | `KwTypeof` | |
| `namespace` | `KwNamespace` | `KwNamespace` | |
| `extern` | `KwExtern` | `KwExtern` | |
| `List` `Dict` `FinalList` `FinalDict` | `KwList` `KwDict` `KwFinalList` `KwFinalDict` | same | container *type* keywords |
| `try` `catch` `finally` | `KwTry` `KwCatch` `KwFinally` | same | |
| `break` `continue` | `KwBreak` `KwContinue` | same | |
| `switch` `case` `default` | `KwSwitch` `KwCase` `KwDefault` | same | |
| `with` | `KwWith` | `KwWith` | |
| `signal` | `KwSignal` | `KwSignal` | |
| `CanAppend` `Append` | `KwCanAppend` `KwAppend` | same | |
| `other` | `KwOther` | `KwOther` | only inside `Append class` |
| `friend` | `KwFriend` | `KwFriend` | |
| `true` `false` | `True` `False` | `KwTrue` `KwFalse` | |
| `null` | `Null` | `KwNull` | |

**Token object.** `class Token { TokenType type; std::string value; int line; int col; }`
(`token.h:140-152`). `line` is 1-based, `col` 0-based. The TS `Token` in this repo additionally has
`start`/`end` offsets, `parts` for interpolated strings and `unterminated` — all of which the
reference compiler lacks but the LSP needs.

### 1.8 `>>` splitting — a lexer/parser tension

Generic arguments close with `>`; nested generics produce `>>`. The reference parser keeps `Shr` as
one token and **mutates the token array** when a `>` is required:

```cpp
void eatGreater(){
    if (check(TokenType::Greater)){ advance(); return; }
    if (check(TokenType::Shr)){
        // 把 >> 拆成两个 >：当前位置改成 Greater，下一位插入一个 Greater
        _tokens[_pos].type  = TokenType::Greater;
        _tokens[_pos].value = ">";
        Token gt(TokenType::Greater, ">", _tokens[_pos].line);
        _tokens.insert(_tokens.begin() + _pos + 1, gt);
        advance();
        return;
    }
    raise(EX_SYNTAX, "Expected '>', but encountered '" + tokenTypeName(current().type) + "'", current().line);
}
```
— `Parser.h:1085-1102`

TypeScript implementation options, in order of preference:

1. Lexer keeps `>>` (`TokenKind.Shr`) and the parser carries a `pendingGreater: number` counter:
   `eatGreater()` consumes one `>` from the current `Shr` and, if more remain, leaves a virtual
   `Greater` in place. All other reads (`current()`, `peek()`) must see the virtual token.
2. Never emit `>>`: emit two `>` tokens and let the *expression* parser fuse adjacent `>` `>` at
   parse time when it needs a shift operator. (Simpler, but `a >> b` then requires lookahead.)
3. Token-array splicing as in C++ (works, but O(n) per split and awkward with offsets).

Whatever is chosen, `<` / `>` scanning in lookahead code must treat `Shr` as **depth − 2**
(exactly as `Parser.h:1272`, `1315`, `2685`, `4022` do).

---

## 2. Program structure (top level)

### 2.1 Program

```
Program      ::= TopLevelItem* EOF
TopLevelItem ::= ...   -- see the dispatch table below
```

`parse()` → `Parser.h:66-290`. The top level is a **flat dispatch chain**; the order of the tests is
part of the grammar (e.g. `@` must be tested before `modify`). Reproduce this order:

| # | Lookahead | Production | Parser.h |
|---|---|---|---|
| 1 | `@` | `AttributeList [ 'modify' ] (ClassDecl \| StructDecl \| Declaration \| InterfaceDecl)` | 79-126 |
| 2 | `modify` | `'modify' Declaration` (must be a function) | 127-146 |
| 3 | `template` | `TemplatePrefix (ClassDecl \| StructDecl \| Declaration)` | 147-177 |
| 4 | `using` | `UsingDecl` | 178-179 |
| 5 | `raise` | `RaiseStmt` | 180-181 |
| 6 | `CanAppend` | `'CanAppend' ClassDecl` | 182-190 |
| 7 | `Append` | `'Append' ClassDecl` | 191-199 |
| 8-9 | `CanAppend`, `Append` | **duplicate, dead branches** | 200-215 |
| 10 | `abstract` | `'abstract' ClassDecl` | 216-225 |
| 11 | `class` | `ClassDecl` | 226-228 |
| 12 | `struct` | `StructDecl` (`isStruct = true`) | 229-232 |
| 13 | `interface` | `InterfaceDecl` (`isInterface = true`) | 233-236 |
| 14 | `namespace` | `NamespaceDecl` | 237-238 |
| 15 | `extern` | `ExternDecl` | 239-240 |
| 16 | `for` | `ForStmt` | 241-242 |
| 17 | `foreach` | `ForeachStmt` | 243-244 |
| 18 | `if` | `IfStmt` | 245-246 |
| 19 | `while` | `WhileStmt` | 247-248 |
| 20 | `do` | `DoWhileStmt` | 249-250 |
| 21 | `try` | `TryStmt` | 251-252 |
| 22 | `switch` | `SwitchStmt` | 253-254 |
| 23 | `with` | `WithStmt` | 255-256 |
| 24 | `signal` | `SignalDecl` | 257-258 |
| 25 | `break` | `'break' ';'` | 259-263 |
| 26 | `continue` | `'continue' ';'` | 264-268 |
| 27 | `enum` | `EnumDecl` | 269-270 |
| 28 | `startsDeclaration()` | `Declaration` (variable **or** function) | 271-281 |
| 29 | `Identifier` | `ExpressionStatement` | 282-283 |
| 30 | otherwise | **error** `Expected declaration, assignment, expression, class, or 'using', but encountered 'X'` | 284-289 |

Notes

* Because the *statement* keywords `for/foreach/if/while/do/try/switch/with/break/continue` are
  accepted at the top level, a Vox program's `main` is a sequence of top-level statements and
  declarations. There is **no** `main` function; defining one is an error (`CHK`):
  `'main' is a reserved entry point in Vox. Top-level statements are executed automatically.
  (hint: put your code at the top level, or rename it to 'start()')` — `Parser.h:4786-4791`.
* Top-level variable declarations get `isGlobal = true` and a synthetic `SemicolonNode` is appended
  to the statement list (`Parser.h:106-117`, `273-279`). Ignore the synthetic semicolon in the LSP.
* `using Code;` is **mandatory** at top level (`CHK`, checked after the whole file is parsed,
  `Parser.h:760-774`): if `vox_mod_Code` was never imported →
  `missing 'using Code;' — every Vox program must import the standard library at the top of the
  file\n  (hint: add 'using Code;' as the first line)` reported at the first token's line.
  It does *not* have to be the first line, merely present.
* The parser pre-scans the whole file for `class`/`interface` names before parsing
  (`prescanClassNames`, `Parser.h:44-64`) so that forward references are recognized. A TS port
  should run the same cheap prescan (or defer such decisions).

### 2.2 `using` — imports

```
UsingDecl ::= 'using' ModulePath ( '.' '*' )? ';'
ModulePath ::= Ident ( '.' Ident )*
```

`parseUsing()` → `Parser.h:1591-1666`; `processImport()` → `1935-1989`.

Implementation reality: the parser **does not parse a grammar**. It consumes *every* token up to `;`
and concatenates their `value` strings (`Parser.h:1599-1621`). Therefore:

* `using Code.edit;` → module `Code.edit`.
* `using Code;` → module `Code`, and **`importAll` is forced to true** (`Parser.h:1623-1625`).
* `using a.b.*;` → trailing `Dot Mul` stripped, `importAll = true` (`Parser.h:1608-1615`).
* `using a.b._init_;` → suffix `._init_` stripped (`Parser.h:1631-1636`).
* **`using path as alias;` does not exist.** `as` would be concatenated: module `pathasalias` →
  `FileNotFoundException: Cannot find module 'pathasalias'`.
* Empty module name → `SyntaxException: Expected module name after 'using'`.
* Missing `;` → `SyntaxException: Expected ';' after 'using'`.

Names and aliases (`sanitizeModuleName`, `Parser.h:1576-1588`): `nsName = "vox_mod_" + moduleName`
with `. / \ :` → `_`, `[A-Za-z0-9_]` kept, everything else → `_`. Aliases registered
(`Parser.h:1644-1660`):

* the **last dot segment** → `nsName` (e.g. `using Code.window.ui;` gives `ui` → `vox_mod_Code_window_ui`),
* if the module starts with `Code.`, the remainder **without** `Code.` → `nsName`
  (e.g. `window.ui` → `vox_mod_Code_window_ui`).

Alias resolution happens in `parseTypeName`, base-class lists, `new`, constraints, attributes and
`parsePostfix` (multi-segment aliases are tried left-to-right, `Parser.h:1497-1515`, `4066-4075`,
`2496-2512`, `4276-4292`, `5470-5482`).

File resolution (`processImport`, `Parser.h:1935-1989`) relative to the current file's directory,
then search dirs, then `.`:

1. `<basePath><ext>` for ext ∈ `.v .voxs .h .hpp .c .cpp` (`basePath` = module with `.` → `/`).
   `.v`/`.voxs` are *inlined and parsed*; the C/C++ extensions become an `ImportNode`.
2. else directory `<basePath>/` containing `_init_.v` and/or `_init_.voxs`
   (else `<dir>/<shortName>.v|.voxs`) — `findInitFiles`, `Parser.h:1376-1416`.
3. else `FileNotFoundException: Cannot find module '<module>'` at the `using` line.

Duplicate imports of the same namespace are ignored (`Parser.h:1942-1948`).

**LSP guidance:** parse `using` as `'using' (Ident|'.'|'*'|any-token)* ';'` with a token-skipping
loop (never fail), derive the module path from identifier/dot tokens only, and treat resolution
failure as a *warning* (`Cannot find module`) not a syntax error. Record the alias(es) so that
`a.b.C` can resolve.

### 2.3 `namespace`

```
NamespaceDecl ::= 'namespace' Ident '{' NamespaceItem* '}'
NamespaceItem ::= ClassDecl
                | NamespaceDecl
                | ExternDecl
                | SignalDecl
                | NamespaceVarOrFunc
NamespaceVarOrFunc ::= 'const'? TypeName Ident
                       ( ParamList FunctionTail
                       | ( '->' ConstraintSet )? ( '=' Expr )?
                         ( ',' Ident ( '->' ConstraintSet )? ( '=' Expr )? )* ';' )
```

`parseNamespace()` → `Parser.h:2000-2048`.

The item set is **exactly** `class`, `namespace`, `extern`, `signal`, and a variable/function
declaration. Anything else is `SyntaxException: Expected declaration in namespace`.

**Not allowed** inside a `namespace` (each yields that error):
`struct`, `interface`, `enum`, `abstract class`, `template<…>`, `@attributes`, `modify`,
`CanAppend`/`Append`, and all statements.

> The docs' table (`…/2.0.0+ Updates/namespace keyword.md`) claims structs, interfaces, abstract
> classes and enums are allowed. The parser disagrees — see §10.

Name restrictions (`vox`, `std`, `vox_mod_*`) are documented but **not enforced** by `Parser.h`.

### 2.4 `extern`

```
ExternDecl     ::= 'extern' '{' ExternItem* '}'        // block form
                 | 'extern' TypeName Ident ParamList ';'   // single form
ExternItem     ::= TemplatePrefix? TypeName Ident ParamList ';'
```

`parseExtern()` → `Parser.h:2182-2219`. Each item becomes a `FunctionDeclNode` with
`isExtern = true`, no body, and (block form only) optional template parameters.
Errors: `Expected function name in extern block`, `Expected function name after 'extern'`.
Note the block form has **no** access modifiers, no attributes, and requires `;` after the params.

### 2.5 `enum`

```
EnumDecl    ::= 'enum' Ident '{' ( EnumMember ( ',' EnumMember )* )? '}' ';'?
EnumMember  ::= Ident ( '=' '-'? Number )?
```

`parseEnum()` → `Parser.h:3751-3812`.

* Explicit values are **integer literals only** (optionally negative); no constant expressions:
  `Expected integer value in enum member`.
* Members are comma separated. A **trailing comma is rejected**: after consuming `,` the loop
  requires an `Identifier`, so `enum E { A, }` reports `Expected enum member name` at `}`.
  (The shipped 2.1.0 binary accepts it — see §10 row 16.)
* The trailing `;` after `}` is **optional** (`match(Semicolon)`), unlike class/struct declarations,
  which never take one.
* Members are registered for *short-name* resolution: a bare `Red` becomes
  `EnumType::Red`-equivalent (`MemberAccessNode`), see `Parser.h:4191-4203`, `3802-3809`.

### 2.6 `signal` (top level)

```
SignalDecl ::= 'signal' Ident ParamList ';'
```

`parseSignal()` → `Parser.h:3622-3649`. `CHK`: duplicate signal name; name colliding with a known
function/class/global variable (`signal 'X' is already declared`,
`signal 'X' conflicts with an existing function / class / variable`).

### 2.7 Classes, structs, interfaces, plus prefixes

```
ClassDecl      ::= ClassKw Ident ( '(' BaseList ')' )? '{' Member* '}'
StructDecl     ::= 'struct'  Ident ( '(' BaseList ')' )? '{' Member* '}'
InterfaceDecl  ::= 'interface' Ident ( '(' BaseList ')' )? '{' Member* '}'
ClassKw        ::= 'class'
BaseList       ::= BaseName ( ',' BaseName )*
BaseName       ::= Ident ( '.' Ident )*        // namespace aliases expanded; stored with '::'
```

`parseClass(isInterface, isCanAppend, isAppend)` → `Parser.h:2430-2946`. The function assumes the
`class`/`struct`/`interface` keyword is current and calls `advance()` first; the *caller* sets
`isStruct` / `isInterface` (`Parser.h:229-236`, `93-97`, `119-123`).

Optional prefixes, all top-level only:

| Prefix | Production | Notes |
|---|---|---|
| `@attr (…)` | `AttributeList ClassDecl` | attributes stored on `ClassNode.attributes` |
| `abstract` | `'abstract' ClassDecl` | `isAbstract = true`; error if next token is not `class` |
| `CanAppend` | `'CanAppend' ClassDecl` | `isCanAppend = true`; error if next token is not `class` |
| `Append` | `'Append' ClassDecl` | `isAppend = true`; requires the class to be `CanAppend` |
| `template<…>` | `TemplatePrefix (ClassDecl \| StructDecl)` | `templateParams` on `ClassNode` |

```cpp
// Parser.h:182-199 — CanAppend / Append prefixes
} else if (check(TokenType::KwCanAppend)){
    int ln = current().line;
    advance();
    if (!check(TokenType::KwClass)){
        raise(EX_SYNTAX, "Expected 'class' after 'CanAppend'", ln);
    }
    auto cls = std::dynamic_pointer_cast<ClassNode>(
        parseClass(false, true, false));
    program->add(cls);
} else if (check(TokenType::KwAppend)){
```

Class-level `CHK` rules (`Parser.h:2438-2466`, `2907-2942`):

| Rule | Message |
|---|---|
| duplicate class name | `class 'X' is already declared as 'class'\|'CanAppend'` |
| `Append` without `CanAppend` | `cannot 'Append' to class 'X': it is not declared as 'CanAppend'` |
| `Append` restates different bases | `Append class 'X' declares bases (…), which differs from its CanAppend declaration (…). Remove the '(…)' from the Append block — the base class is defined once by CanAppend.` |
| interface with fields | `Interface 'X' cannot have fields` |
| interface method with body | `Interface method 'm' cannot have a body` |
| more than one **class** base | `Class 'X' can inherit from at most one class; multiple inheritance is only allowed with interfaces` |
| `override` without a base method | `method 'X.m()' is marked 'override', but no method with that name exists in any base class` |
| base class that is not known (checked later) | `class 'X' is not defined` |

`struct` is only a flag (`isStruct`) — the grammar is identical to `class`. Interfaces default
`baseIsInterface = true`.

### 2.8 Attributes (`@`)

```
AttributeList ::= Attribute+
Attribute     ::= '@' Ident ( '.' Ident )* ( '(' ( Expr ( ',' Expr )* )? ')' )?
```

`parseAttributes()` → `Parser.h:5449-5501`.

* Multiple attributes may be stacked (`while (check(At))`).
* Arguments are arbitrary expressions (not just literals): `@doc("x", 1 + 2)`.
* **Allowed positions**
  * top level, before `class`/`struct`/`interface`/a declaration, optionally followed by `modify`
    (`Parser.h:79-126`);
  * inside a class body, before any member (`Parser.h:2573-2576`).
  * **Not** before `namespace`, `enum`, `signal`, `extern`, `using`, `CanAppend`/`Append`/`abstract`,
    `template` (attribute + `modify` + `struct` etc. is fine only per the `@` branch), and not on
    statements, parameters, fields (individually) or enum members.
* **Storage**: `FunctionDeclNode.attributes`, `ClassNode.attributes`. `VariableDeclNode` has **no**
  attributes field, so `@reactive int x = 0;` *parses* but the attribute is **silently dropped**
  (`Parser.h:98-118`). See §10 — this is why `@reactive` cannot work in V1.7.0.
* Semantic use (`CHK`): only `attributes[0]` is a decorator on a **function**
  (`AstNodes.h:2339-2416`, `Parser.h:9042-9160`). The decorator must be a `modify` function:
  `decorator 'X' (used on 'Y') must be declared with 'modify' keyword`.
  Decorated functions must not be templates or variadic.
  Extra attributes beyond the first are parsed and ignored.
* `@` is also a string prefix (`@"…"`, `@$"…"`), see §1.5. **The lexer decides this**, so a parser
  sees `At` only for true attributes.

### 2.9 `modify`

```
ModifyDecl ::= 'modify' Declaration        // declaration must be a function
```

`Parser.h:127-146`, and after attributes at `82-87`, `101-104`. Error:
`Expected function declaration after 'modify'`. `modify` is only legal at the top level
(not inside `namespace` or `class`). It marks `FunctionDeclNode.isModify`, which is what makes the
function usable as a decorator.

### 2.10 `template` prefix

```
TemplatePrefix ::= 'template' '<' 'typename' Ident ( ',' 'typename' Ident )* '>'
```

`parseTemplatePrefix()` → `Parser.h:4743-4769`. Errors:
`Expected 'typename' in template parameter list`, `Expected template parameter name`,
and `Expected '>' …` via `eatGreater` (handles `>>` splitting).

Valid followers at top level: `class`, `struct`, or a declaration (function/variable)
(`Parser.h:147-177`). Error otherwise:
`Expected class, struct, or function after 'template<...>'`.

Inside `extern { }` the prefix is also allowed (`Parser.h:2188-2192`) — this is how stdlib files
declare generic C++ helpers:

```vox
// D:\VoxCompiler_2.1.0\Lib\Code\asyncio.v:23-35
extern {
    template <typename T>
    Task<T> vox_task_run(any fn);

    template <typename T>
    T vox_task_get(Task<T> h);
}
```

Template parameter names become visible as types during the parser's semantic passes
(`_templateParams`, `Parser.h:9232`, `9332`, `9400`, `9440`) and appear on `ClassNode.templateParams`
/ `FunctionDeclNode.templateParams`.

---
## 3. Types

```
TypeName        ::= TypeHead ( '[' ']' )* ( '?' )*
                    -- each '[]' rewrites T to List<T>; each '?' appends '?'

TypeHead        ::= ContainerType GenericArgs? FuncTypeSuffix?
                  | PrimitiveType FuncTypeSuffix? GenericArgs?
                  | QualifiedName GenericArgs? FuncTypeSuffix?

ContainerType   ::= 'List' | 'FinalList' | 'Dict' | 'FinalDict'
PrimitiveType   ::= 'int' | 'int8' | 'int16' | 'int32' | 'int64'
                  | 'uint8' | 'uint16' | 'uint32' | 'uint64' | 'byte'
                  | 'float' | 'double' | 'bool' | 'char' | 'string'
                  | 'void' | 'any'
QualifiedName   ::= Ident ( '.' Ident )*
GenericArgs     ::= '<' TypeName ( ',' TypeName )* '>'
FuncTypeSuffix  ::= '(' ( TypeName Ident? ( ',' TypeName Ident? )* )? ')'
```

`parseTypeName(bool stopAtLParen = false)` → `Parser.h:1419-1574`.

Key excerpt (the container branch, which also shows the function-type suffix):

```cpp
if (isContainerStart(current().type)){
    tn = advance().value;
    if (match(TokenType::Less)){
        tn += "<" + parseTypeName();
        while (match(TokenType::Comma)){
            tn += ", " + parseTypeName();
        }
        eatGreater();
        tn += ">";
    }
    // ★ 新增：函数类型 List<int>(...)
    if (!stopAtLParen && check(TokenType::LParen)){
        advance();   // (
        tn += "(";
        if (!check(TokenType::RParen)){
            tn += parseTypeName();
            if (check(TokenType::Identifier)){ advance(); }   // param name swallowed
            while (match(TokenType::Comma)){
                tn += ", " + parseTypeName();
                if (check(TokenType::Identifier)){ advance(); }
            }
        }
        eat(TokenType::RParen);
        tn += ")";
    }
}
```
— `Parser.h:1422-1450`

Behavioural details

| Detail | Consequence |
|---|---|
| `isContainerStart` = `List`, `FinalList`, `Dict`, `FinalDict` (`Parser.h:1119-1124`) | These four are hard keywords; a user class may not be named `List` |
| `isTypeKeyword` = all primitives incl. `void` and `any` (`Parser.h:1104-1117`) | `void` is a first-class type |
| Type names are stored **as text** in the AST (`std::string typeName`) | The LSP needs its own structured `TypeNode`; keep the original text for hover |
| Dotted names become `::`-joined internal names (`Parser.h:1513`) | `Code.math.PI`-style type paths are stored as `vox_mod_Code_math::PI`; map back to dots for display |
| Generic argument lists are recursive and accept any `TypeName` | `Dict<string, List<int>>` works; `>>` is split by `eatGreater` |
| `FuncTypeSuffix` accepts **optional parameter names**, which are parsed and discarded | `int(int x)` and `int(int)` both yield the text `int(int)`; `void()` is a valid type |
| `[]` suffix loop rewrites to `List<T>` (`Parser.h:1562-1566`) | `int[]` ≡ `List<int>`; repeated `[][]` yields `List<List<int>>` at the *type* level, but see the declaration-lookahead caveat in §4.1 |
| `?` suffix loop appends `?` (`Parser.h:1568-1571`), and runs **after** the `[]` loop | `int[]?` → `List<int>?` is OK; `int?[]` is **not** (the `[]` loop has already passed) |
| `stopAtLParen = true` disables the function-type suffix | Used by `parseLambda` (`Parser.h:2287`) and container casts (`Parser.h:4360`) so `int(x)` is a cast, not a function type |
| No `const` / `ref` / `weak` / `tuple` / `&` in types (`NORM`) | `const` is only a *declaration* modifier; `ref` only a *parameter/call* modifier |
| `self` is **not** a type | It is only accepted as a method return type (`Parser.h:2658-2661`) or a parameter type (`Parser.h:2981`) |
| `any` prints/behaves as a normal type name | `isTypeKeyword` includes `KwAny` |

`EXT` (shipped binary only): `tuple<T1,…>` and `tuple[T1,…]` are valid types; `weak T` is not
(probe `weak A a = null;` → `TypeException: Expected type name`).

---

## 4. Declarations and parameters

### 4.1 `startsDeclaration()` — the declaration/expression decision

Because expressions and declarations both start with an identifier or a type keyword, the parser
uses a pure lookahead predicate (`Parser.h:1214-1296`):

```
DeclStart? ::= 'const'
            | ContainerType …                     -- always a declaration
            | PrimitiveType ( Ident
                            | '?' Ident
                            | '[' ']' Ident
                            | '(' … ')' '?'? Ident )
            | Ident ( '.' Ident )* '<' … '>'? '?'* ( Ident | '[' ']' Ident )
```

Excerpt:

```cpp
if (isTypeKeyword(current().type)){
    if (peek(1).type == TokenType::Identifier) return true;            // int x
    if (peek(1).type == TokenType::Question && peek(2).type == TokenType::Identifier) return true;  // int? x
    if (peek(1).type == TokenType::LBracket &&
        peek(2).type == TokenType::RBracket &&
        peek(3).type == TokenType::Identifier) return true;            // int[] x
    if (peek(1).type == TokenType::LParen){                            // int(int) x
        … balance parens …
        while (… Question) i++;                                        // int(int)? x
        if (… Identifier) return true;
    }
    return false;
}
```
— `Parser.h:1219-1250`

Port this predicate literally. Two consequences worth encoding as tests:

* `int[][] x;` → the lookahead only recognises **one** `[]` pair, so this is not a declaration and
  the statement is parsed as an expression → syntax error. Likewise `int?[] x;`.
* `a.b.c < d` where `a.b.c` is followed by `<` is scanned as a possible generic type; the scan
  bails out on any token that cannot appear in a type (`Parser.h:1264-1277`) so `a.b < c` stays an
  expression.
* Function-type variables need a type keyword *and* a balanced `(` … `)` followed by an identifier:
  `int(int) f = …;` is a declaration.

Also relevant: `startsNestedFunction()` (`Parser.h:3029-3062`) — same shape but requires
`… Ident '('` at the end; it is tested **before** `startsDeclaration()` in statement position.

### 4.2 Top-level / statement declaration

```
Declaration    ::= 'const'? TypeName Ident
                   ( ParamList FunctionTail
                   | ( '->' ConstraintSet )? ( '=' InitExpr )?
                     ( ',' Ident ( '->' ConstraintSet )? ( '=' InitExpr )? )* ';' )
FunctionTail   ::= ( ':' SignalPath )? ( ';' | Block )
SignalPath     ::= ( Ident | 'self' | 'super' ) ( '.' Ident )*
```

`parseDeclaration()` → `Parser.h:4772-4796`; `parseVariableDeclaration()` → `4873-4919`;
`parseFunctionDeclaration()` → `5038-5111`.

* The **only** difference between a variable and a function declaration is the token after the
  name: `(` → function.
* Function declarations may end with `;` (signature only, `body == nullptr`) — used for
  forward declarations and interface-like functions at the top level (`Parser.h:5078-5083`).
* `const` before a function is an error (`CHK`): `Function cannot be const`
  (`Parser.h:4783`), and a trailing `const` after a free function's `)` is also an error:
  `'f' is a free function; only class methods can be declared const` (`Parser.h:5086-5091`).
* The signal-subscription clause `: e` / `: a.b.e` / `: self.e` / `: super.e` is parsed
  **before** the `;`/body decision (`Parser.h:5041-5076`).
* Variable declarators share the type; each may have its own `->` constraint and initializer.
  Missing initializer → `defaultValue(type)` (`Parser.h:9946-9956`): `bool` → `false`,
  integer types → `0`, `float` → `0.0f`, `double` → `0.0`, everything else → **no initializer**
  (the LSP should treat "declared without initializer" as a semantic state, not a default value).
* `;` is required and consumed by `parseVariableDeclaration`; the diagnostic is special-cased:

```cpp
if (!check(TokenType::Semicolon)){
    raise(EX_SYNTAX,
          "Expected ';' after variable declaration, but encountered "
          + tokenTypeName(current().type)
          + "\n  (hint: did you forget a ';' at the end of the previous line?)",
          current().line);
}
```
— `Parser.h:4909-4916`

* `InitExpr` — `parseInitializerExpr(typeName)` (`Parser.h:5232-5252`): if the initializer starts
  with `(` and the matching `)` is followed by `=>`, it is parsed as an *argument* (which handles
  inferred lambdas and named/assign forms); otherwise a plain `Expression`.

### 4.3 Parameter lists

```
ParamList   ::= '(' ( ParamItem ( ',' ParamItem )* ','? )? ')'
ParamItem   ::= '/'                                   -- positional-only separator
              | '*'                                   -- keyword-only separator (alone)
              | Param
Param       ::= '*'? ( '&' | 'ref' )? 'const'?
                ( 'self' | TypeName )
                ( '&' | 'ref' )?
                Ident
                ( '->' ConstraintSet )?
                ( '=' Expr )?
```

`parseParamList()` → `Parser.h:2949-3005`.

```cpp
Param p;
p.isKwOnly = kwOnly;
if (check(TokenType::Mul)){ p.isVariadic = true; advance(); }
if (check(TokenType::Amp) || check(TokenType::KwRef)){ p.isRef = true; advance(); }
if (check(TokenType::KwConst)){ p.isConst = true; advance(); }
if (check(TokenType::KwSelf)) p.type = advance().value;
else                          p.type = parseTypeName();
if (check(TokenType::Amp) || check(TokenType::KwRef)){ p.isRef = true; advance(); }
if (!check(TokenType::Identifier)){
    raise(EX_SYNTAX, "Expected parameter name", current().line);
}
p.name = advance().value;
if (match(TokenType::ArrowRight)){ p.constraint = parseConstraint(); }
if (match(TokenType::Equal)){ p.defaultValue = parseExpression(); }
```
— `Parser.h:2972-2999`

Rules and gotchas

| Construct | Spelling | Notes |
|---|---|---|
| positional-only marker | `/` (`TokenType::Div`) | `if (check(Div)) { advance(); match(Comma); for (p : params) p.isPosOnly = true; continue; }` → marks **all parameters seen so far** (`Parser.h:2955-2961`) |
| keyword-only marker | `*` **alone** (next token `,` or `)`) | sets `kwOnly = true` for the rest (`Parser.h:2963-2970`) |
| variadic | `*T name` | `*` followed by a type; more than one is syntactically accepted; not required to be last (codegen treats it as a pack) |
| by-reference | `ref T name` **or** `&T name` | both before and after the type are accepted (`ref int x`, `int& x`, `int ref x`) |
| const | `const T name` | **only after** the optional `ref`/`&` and *before* the type. `const ref int x` → `TypeException: Expected type name` because `ref` is not a type |
| default | `= Expr` | parsed as a full expression; evaluated at the call site by codegen |
| constraint | `-> Cls[args] & Cls2` | after the name, before the default (`Parser.h:2991-2994`) |
| trailing comma | `f(int a,)` | accepted (`if (!match(Comma)) break;` then `eat(RParen)`) |
| empty list | `f()` | accepted |
| `self` param type | `f(self x)` | becomes the literal type string `"self"` |

Documented-but-unsupported: `const ref T` order (`DOC`/`EXT`; the shipped binary accepts both
orders — see §10).

### 4.4 Assignment expressions `( a = b ; a )`

```
AssignExpr   ::= '(' AssignPair+ Expr ')'
AssignPair   ::= LValue AssignOp Expr ';'
AssignOp     ::= '=' | '+=' | '-=' | '*=' | '/=' | '%='
LValue       ::= PostfixExpr            -- variable, member, index, self
```

`looksLikeAssignmentPrefix()` → `Parser.h:5115-5160`; `tryParseAssignExpr()` → `5165-5227`.
`AssignExprNode` holds `assigns: AssignPair[]` + `finalExpr` (`AstNodes.h:543-595`).

Where it is allowed (all via `tryParseAssignExpr()`):

* inside `( … )` in expression position (`Parser.h:4429-4432`),
* as a **call argument** (so `f(a = 1; a)` needs no parens, `Parser.h:5383-5385`),
* as the condition of `if` / `while` / `do … while` (`Parser.h:3276-3280`, `3309-3313`,
  `3339-3343`).

Where it is **not** allowed: as a general expression operand (`x = y` is not an expression; there is
no assignment level in §7's precedence table), so `a = b = c`, `f(x = 1)` (single assignment
without a final `; expr`), `return x = 1;` are all syntax errors.

`i++` inside an assignment expression is normalized to `+= 1` (`Parser.h:5182-5186`).

The lookahead that guards the construct is deliberately narrow:

```cpp
bool looksLikeAssignmentPrefix() const {
    if (!check(TokenType::Identifier)) return false;
    std::size_t i = 1;
    while (_pos + i < _tokens.size()){
        TokenType t = _tokens[_pos + i].type;
        if (t == TokenType::LBracket){ …balance brackets… }
        else if (t == TokenType::Dot){ i++; if (…Identifier) i++; else break; }
        else break;
    }
    …
    if (t == Equal|PlusEqual|SubEqual|MulEqual|DivEqual|ModEqual) return true;
    if (t == PlusPlus || t == SubSub) return t+1 is Semicolon;
    return false;
}
```
— `Parser.h:5115-5160`

It only recognizes `Ident ( '[' … ']' | '.' Ident )* Op`, i.e. it does not see through
parenthesized lvalues or `self`/`super` prefixes. `self.x = 1; self.x` therefore fails to be
recognized as an assign-expr (it falls back to `parseExpression`). Keep that limitation or
generalize it deliberately.

`EXT`: 2.1.0 documents *declarations* inside assign-expressions
(`int b = (int c = 1; c);`). `Parser.h` V1.7.0 cannot parse this; the shipped binary can.

### 4.5 Simple statements (used by `for`)

```
SimpleStatement ::= Expression ( ( '=' | '+=' | '-=' | '*=' | '/=' | '%=' ) Expression )?
```

`parseSimpleStatement()` → `Parser.h:4494-4588`. Used for the `for` init (when not a declaration)
and the `for` step. It does **not** consume a `;`. Returns `ExpressionStatementNode` or
`AssignmentNode` (with `isCompound`/`compoundOp` for the compound forms).

---

## 5. Class / struct / interface bodies

```
Member        ::= AttributeList? Access? ( SignalMember | FriendDecl | MemberDecl )
Access        ::= 'public' | 'private' | 'protected'
SignalMember  ::= 'signal' Ident ParamList ';'
FriendDecl    ::= 'friend' ( '*' | Ident ( ',' Ident )* ) ';'
MemberDecl    ::= MemberMods TypeOpt Ident ( MethodTail | FieldTail )
MemberMods    ::= ( 'static' | 'override' | 'abstract' | 'const' )*
TypeOpt       ::= ε | 'self' | TypeName
MethodTail    ::= ParamList ( ':' SignalPath )? 'const'? ( ';' | Block )
FieldTail     ::= ( '->' ConstraintSet )? ( '=' InitExpr )?
                  ( ',' Ident ( '->' ConstraintSet )? ( '=' InitExpr )? )* ';'
```

`parseClass()` member loop → `Parser.h:2571-2906`.

```cpp
while (!check(TokenType::RBrace) && !check(TokenType::END)){
    std::vector<Attribute> memberAttrs;
    if (check(TokenType::At)){ memberAttrs = parseAttributes(); }

    if (check(TokenType::KwPublic) || check(TokenType::KwPrivate) ||
        check(TokenType::KwProtected)){
        currentAccess = advance().value;
    }

    // ★ 类内 signal 声明：`public signal e();`
    if (check(TokenType::KwSignal)){ … }

    if (check(TokenType::KwFriend)){ … }

    bool isStatic = false; bool isOverride = false;
    bool isAbstractMethod = false; bool isFieldConst = false;
    while (check(TokenType::KwStatic) || check(TokenType::KwOverride)
        || check(TokenType::KwAbstract) || check(TokenType::KwConst)){
        if (check(TokenType::KwStatic)) { isStatic = true; advance(); }
        else if (check(TokenType::KwOverride)){ … isOverride = true; advance(); }
        else if (check(TokenType::KwAbstract)){ isAbstractMethod = true; advance(); }
        else { isFieldConst = true; advance(); }
    }
```
— `Parser.h:2571-2653`

### 5.1 Access modifiers

* Default access is `public` (initialised before the loop, `Parser.h:2570`).
* A modifier applies to the **single member declaration that follows it** — after every member,
  `currentAccess` is reset to `"public"` (`Parser.h:2905`, and for `signal`/`friend` too).
  So:

```vox
class A {
    private int a;      // private
    int b;              // public (reset)
    private int c, d;   // both private (same declaration)
    // signal/friend are also single-shot
}
```

* Unknown modifiers (`extern`, `inline`, `final`, `sealed`, `public static` in the other order,
  `virtual`) are **not** keywords → they lex as identifiers and the member parse fails with
  `Expected member name in class body` / a type error.

### 5.2 Member modifiers

`static`, `override`, `abstract`, `const` — in any order, repeats allowed, all optional.

* `const` **before the type** ⇒ *const field* (`isFieldConst`), not a const method.
* `const` **after the parameter list** ⇒ *const method* (`Parser.h:2786-2800`).
* `abstract` on a method forces signature-only: the next token must be `;`, else
  `TypeError: abstract method 'm' must not have a body` (`Parser.h:2821-2829`).
* A class containing any `abstract` method becomes abstract automatically (`Parser.h:2926-2928`).

### 5.3 Return type detection

`self` ⇒ the class's own name; container keyword or primitive ⇒ `parseTypeName()`; identifier ⇒ a
lookahead skips `.Ident` chains, `<…>` generics and `?`, and only if an `Identifier` follows is it
a type (`Parser.h:2658-2701`).

Consequence: **the return type is optional** in the parser's eyes. `x = 1;` inside a class body
parses as a *field* with an empty type name; `foo() { }` parses as a method with an empty return
type. Do not treat `returnType === ""` as a syntax error in the LSP; report it as a semantic
problem ("missing type") instead.

`CHK`: a member name equal to the class name is rejected —
`member name 'X' conflicts with the class name. In C++, a member function with the same name as its
class is treated as a constructor. Use '_init_' for constructors instead.`
(`Parser.h:2709-2715`).

### 5.4 Methods

* Constructors: the *name* `_init_` (`m.isCtor = (memName.value == "_init_")`); its `name` is
  rewritten to the class name and `returnType` is cleared (`Parser.h:2722`, `2742-2743`).
  Any declared return type on `_init_` is discarded. Convention is `self _init_(…)` or
  `void _init_(…)`; **`self` is the documented form and appears throughout the stdlib**
  (`Lib/Code/_init_.v:146`: `public self _init_() {`).
* Destructor: the name `_del_`; must take 0 parameters, return `void`/nothing, cannot be `const`,
  cannot be declared in an interface (`Parser.h:2802-2819`).
* Signal subscription: `')' ':' SignalPath` (`Parser.h:2747-2784`). `self.e` / `super.e` prefixes
  are accepted, dotted paths are joined, and the **short name** (last segment) is stored for the
  "did you mean" checks.
* `const` method after the subscription clause.
* Body: `;` ⇒ signature only (interface / abstract / extern-ish), `{ … }` ⇒ body.
* Append blocks: no constructors, no destructors, no `abstract`, no `override`, no fields, no
  signals (`Append methods cannot be 'override' (only subclasses can override)`,
  `Append block cannot define constructor|destructor|declare signals|declare fields`,
  `Append methods cannot be 'abstract'`).

### 5.5 Fields

`FieldTail` allows **multiple declarators** sharing the type, each with its own constraint and
initializer (`Parser.h:2879-2902`):

```vox
class A {
    public int x = 1, y, z = 3;      // three fields, type int
    private string a -> edit.Range[0,10], b;
    static const int K = 7;
}
```

`CHK`/syntax notes: `Expected field name after ','`; `Append block cannot declare fields`.

### 5.6 Signals in classes

`public signal e(int a);` — `ClassSignal { access, name, params, line }`
(`AstNodes.h:2861-2866`). Access is the current access modifier. Signals are treated as instance
members for resolution, and a method subscribes with `: e`.

### 5.7 `friend`

Only meaningful inside `CanAppend` classes:

```
FriendDecl ::= 'friend' ( '*' | Ident ( ',' Ident )* ) ';'
```

`friend *;` ⇒ `allowAppendFriend = true`; `friend heal, restore;` ⇒ named append methods.
`friend` is *not* a C++-style class friendship. A warning is emitted for names that match nothing:
`friend 'X' in class 'Y' names neither a member nor an Append method — it's a no-op`
(`Parser.h:619`).

### 5.8 `interface` specifics

* No fields: `Interface 'X' cannot have fields`.
* Methods may be declared `;` only; a body is rejected.
* No `_del_`.
* Interface methods are implicitly virtual; implementers must define them or the class must be
  `abstract`: `Class 'X' does not implement interface method 'I.m()'`,
  `Class 'X' must implement abstract method 'B.m()'`.

### 5.9 Magic methods

Names that get special treatment (see §11.3 for the full table with signatures):

* `_init_` — constructor (checked by name only)
* `_del_` — destructor
* `_new_` — conversion constructor; must take exactly 1 parameter
* `_startWith_` / `_endWith_` — `with` hooks (no parser validation)
* `_bool_` — must take 0 params and return `bool`
* `_string_` — must take 0 params and return `string`
* `_eq_ _ne_ _lt_ _le_ _gt_ _ge_` — exactly 1 param of the enclosing class type, return `bool`
* `_add_ _sub_ _mul_ _div_ _mod_` — exactly 1 param of the class type, return the class type
* `_index_ _call_ _hash_ _int_ _char_ _float_ _double_ _neg_ _not_` — documented, used by codegen,
  **not validated** by `Parser.h`

Validation messages are in `checkClassMagicMethods()` (`Parser.h:9836-9933`) and are emitted for
*every* class, e.g. `A._bool_() must return 'bool', got 'int'`.

---

## 6. Statements

```
Statement ::= ReturnStmt | RaiseStmt | ForStmt | ForeachStmt | IfStmt | WhileStmt
            | DoWhileStmt | TryStmt | SwitchStmt | WithStmt | BreakStmt | ContinueStmt
            | NestedFunctionDecl | Declaration ';' | ExpressionStatement

Body      ::= Block | Statement            -- parseBlockOrStatementInto, Parser.h:3016-3026
Block     ::= '{' Statement* '}'
```

`parseStatementInto()` → `Parser.h:3407-3479` (dispatch order below);
`parseBlockInto()` → `3007-3013` (the enclosing braces are consumed by the caller).

Dispatch order: `return`, `raise`, `for`, `foreach`, `if`, `while`, `do`, `try`, `switch`, `with`,
`break`, `continue`, `startsNestedFunction()`, `startsDeclaration()`, then
`Identifier`/`self`/`super`/`other` → expression statement, else
`Expected statement, but encountered <tok>`.

**There is no empty statement and no stand-alone block statement.** `;` alone, `{ … }` as a
statement, and expression statements starting with `(`, `[`, `{`, a literal or a unary operator are
all syntax errors ("Expected statement, but encountered …"). `(a = 1; a);` is therefore invalid at
statement level unless written as a declaration initializer or call argument.

### 6.1 `return`, `break`, `continue`

```
ReturnStmt   ::= 'return' Expression? ';'
BreakStmt    ::= 'break' ';'
ContinueStmt ::= 'continue' ';'
```

`Parser.h:3408-3420`, `3439-3448`. **Syntactically** both `return;` and `return expr;` are accepted
in every context (including the top level, where the return type is the implicit `main`'s `void`).
Semantic checks then reject:

* `return expr;` in a `void` function **or at the top level** → `void function cannot return a value`,
  and `return null;` gets the more specific
  `void function cannot return 'null' — use a bare 'return;' instead` (`Parser.h:9630-9645`);
* a bare `return;` in a non-void function → `function returning 'T' must return a value`;
* `break`/`continue` outside loops → `'break' outside of loop or switch`,
  `'continue' outside of loop` (`Parser.h:9552-9559`).

### 6.2 `raise`

```
RaiseStmt ::= 'raise' ExceptionName '(' Expression ')' ';'
```

`parseRaise()` → `Parser.h:2222-2282`. `ExceptionName` must be an `Identifier` **and** a *known*
exception — a built-in (`variables.cpp`: `NameException, IndexException, IndexOutException,
TypeException, SyntaxException, ZeroDivisionException, ValueException, ArgumentException,
FileNotFoundException, PermissionException, IOException, MemoryException`) or a class deriving
`Exception` seen earlier. Otherwise (`CHK`):
`'X' is not a known exception type` (caret over the name).
Note the message argument is required (exactly one expression, parenthesised).

### 6.3 `for`

```
ForStmt ::= 'for' '(' ForInit? ';' Expression? ';' SimpleStatement? ')' Body
ForInit ::= 'const'? TypeName Ident …          -- parseDeclarationBody, no ';' consumed
          | SimpleStatement
```

`parseFor()` → `Parser.h:3095-3125`. `for (;;)` is valid. The init may declare one or more
variables with initializers (`parseDeclarationBody`, `Parser.h:4454-4492`) or be a simple
statement. The step is a `SimpleStatement` (so `i++`, `i += 2`, `f()`).

### 6.4 `foreach`

```
ForeachStmt ::= 'foreach' '(' FeDecl ( ',' FeDecl )* ';' FeIn ( ',' FeIn )* ')' Block
FeDecl      ::= TypeName Ident
              | Ident                       -- shares the previous declared type
FeIn        ::= Ident 'in' Expression
```

`parseForeach()` → `Parser.h:3127-3266`.

* Variables are declared **first**, separated by `,`, then `;`, then one `in` clause per variable.
* The shared-type shorthand triggers when the current token is an `Identifier` whose next token is
  `;` or `,` and a previous type exists (`Parser.h:3147-3157`) — so
  `foreach (int? i, j; i in a, j in b)` declares both as `int?`.
* `CHK`: `'x' was not declared in foreach` (an `in` clause for an undeclared name);
  `variable 'x' declared in foreach but has no 'in' clause`;
  a warning for non-nullable types in multi-variable form:
  `multi-variable 'foreach' variable 'x' has non-nullable type 'int'. When the iterable is shorter
  than others, it will hold the default value (0 / "") instead of null. Use 'int?' if you need
  null.`
* The body **requires braces** (`eat(LBrace)` / `eat(RBrace)`).
* Nullable loop variables (`T?`) are marked so that uses insert a deref; irrelevant to parsing but
  needed for hover types.

### 6.5 `if` / `while` / `do … while`

```
IfStmt      ::= 'if' '(' Cond ')' Body ( 'else' ( IfStmt | Body ) )?
WhileStmt   ::= 'while' '(' Cond ')' Body
DoWhileStmt ::= 'do' Body 'while' '(' Cond ')' ';'
Cond        ::= AssignExpr | Expression
```

`Parser.h:3269-3349`. `else if` is just `else` + `IfStmt` (recursive, no special token).
`do` without `while` → `Expected 'while' after 'do' block`.
The condition may be an assignment expression `(i = i + 1; i < 5)` but **not** a declaration.

### 6.6 `switch`

```
SwitchStmt ::= 'switch' '(' Expression ')' '{' SwitchArm* '}'
SwitchArm  ::= 'case' Expression WhenGuard? ':' Statement*
             | 'default' WhenGuard? ':' Statement*
WhenGuard  ::= 'when' ( TypeName ( ('&&'|'||') Expression )*
                       | Expression )
```

`parseSwitch()` → `Parser.h:3482-3572`.

```cpp
if (check(TokenType::KwCase)){
    advance();
    AstNodePtr value = parseExpression();
    AstNodePtr whenCond = nullptr;
    // ★ 解析 when 条件（注意 when 是 Identifier，且后面不能直接是冒号）
    if (check(TokenType::Identifier) && current().value == "when" && peek(1).type != TokenType::Colon) {
        advance(); // 吃掉 when
        bool isType = isTypeKeyword(current().type) || isContainerStart(current().type);
        if (!isType && check(TokenType::Identifier) && _knownClasses.count(current().value) > 0 && peek(1).type != TokenType::LParen) {
            isType = true;
        }
        if (isType) {
            std::string typeName = parseTypeName();
            whenCond = std::make_shared<IsNode>(expr, typeName, current().line);
            while (check(TokenType::AmpAmp) || check(TokenType::PipePipe)) { … }
        } else {
            whenCond = parseExpression();
        }
    }
    eat(TokenType::Colon);
```
— `Parser.h:3492-3522`

Facts the LSP must implement:

* `when` is a **contextual identifier**, not a keyword. It is a guard only when followed by
  something other than `:`.
* If the guard starts with a type keyword/container keyword — or with a known class name not
  followed by `(` — the guard is parsed as an **`is` type test** on the switch subject, optionally
  chained with `&&`/`||` and further expressions (`case x when int && age >= 18:`).
  Otherwise it is an ordinary expression.
* Case bodies are **statement lists without braces**, terminated by the next `case`/`default`/`}`.
* **No fallthrough and no `break` needed**: each arm is independent (lowered to `if/else if`).
  `break;` is nevertheless legal inside a switch (`'break' outside of loop or switch` implies
  switch counts as a breakable context).
* `default` may appear anywhere (even before a `case`) and may carry a `when` guard.
* `Expected 'case' or 'default' in switch body` for anything else at arm position.

### 6.7 `try` / `catch` / `finally`

```
TryStmt      ::= 'try' Block CatchClause* FinallyClause?
CatchClause  ::= 'catch' '(' Ident Ident? ')' Block
FinallyClause::= 'finally' Block
```

`parseTry()` → `Parser.h:3352-3405`.

* The exception type is a plain `Ident` (not a full type path!) and the variable name is optional
  (defaults to the internal name `_e`).
* All parts require braces.
* At least one `catch` or `finally` is mandatory:
  `try must have at least one catch or finally`.
* `Expected exception type in catch`.

### 6.8 `with`

```
WithStmt ::= 'with' '(' WithHead ')' Block
WithHead ::= Expression
           | Ident '=' Expression
           | Ident Ident '=' Expression        -- Type name = init
```

`parseWith()` → `Parser.h:3575-3619`. The parser speculates:
`Identifier Identifier '='` → type+name; `Identifier '='` → name; otherwise it rewinds and parses a
plain expression. Note the "type" is captured as a raw string (no dots/generics), and the body
**requires braces**. Semantics: calls `_startWith_()`/`_endWith_()` if the class defines them
(`_classesWithWith`).

### 6.9 Nested functions (`NORM` in V1.7.0)

```
NestedFunctionDecl ::= TypeName Ident ParamList ( '=>' 'ref'? )? Block
```

`startsNestedFunction()` → `Parser.h:3029-3062`; `parseNestedFunction()` → `3065-3092`.
Tested **before** `startsDeclaration()` precisely so `void test2(` is not mistaken for a variable
declaration. `=> ref` marks the nested function as capturing by reference (same codegen path as
`=> ref` lambdas). Nested functions do **not** support `template`, modifiers, or a `;` form.

`EXT` note: the shipped 2.1.0 binary evaluates `startsDeclaration()` first and therefore rejects
nested functions with `Expected ';', but encountered '('`. The union grammar should accept them.

### 6.10 Declaration and expression statements

```
DeclarationStmt    ::= 'const'? TypeName Ident … ';'
ExpressionStatement ::= Expression
                      | Expression ( '=' | '+=' | '-=' | '*=' | '/=' | '%=' ) Expression ';'
                      | Expression ';'
```

`Parser.h:3454-3472`, `4454-4492`, `4591-4740`. Interesting details:

* The declaration statement consumes its own `;` (`eat(Semicolon)` in `parseStatementInto`).
* Local names are registered in the current scope after the declaration, so subsequent statements
  can resolve them (`Parser.h:3460-3467`).
* Regardless of the statement form, the **last** branch requires `;`, and its diagnostic is the
  most important "missing semicolon" message in the language (see §9.3).
* A bare call statement records a traceback span (`ExpressionStatementNode.trace*`,
  `Parser.h:4678-4697`) — irrelevant to the LSP.
* `self` / `super` / `other` may start an expression statement (the dispatch accepts those
  keywords) even though `self;` alone is pointless.

---
## 7. Expressions

### 7.1 Precedence and associativity

From lowest to highest binding (`parseExpression` → `parsePipePipe` → `parseAmpAmp` → `parsePipe`
→ `parseCaret` → `parseAmp` → `parseComparison` → `parseShift` → `parseAdditive` →
`parseMultiplicative` → `parseUnary` → `parsePostfix` → `parsePrimary`):

| Lvl | Operators (exact spelling) | Assoc | AST | Parser.h |
|---:|---|---|---|---|
| 0 | `?:` ternary, and `??` (see note) | right for `?:`, left for `??` | `TernaryNode`, `NullCoalesceNode` | 3652-3669 |
| 1 | `\|\|` | left | `BinaryNode` | 3671-3680 |
| 2 | `&&` | left | `BinaryNode` | 3682-3691 |
| 3 | `\|` | left | `BinaryNode` | 3693-3702 |
| 4 | `^` | left | `BinaryNode` | 3704-3713 |
| 5 | `&` | left | `BinaryNode` | 3715-3724 |
| 6 | `<` `>` `<=` `>=` `==` `!=` `is` `in` | left (chaining allowed) | `BinaryNode`, `IsNode`, `IsNullNode` | 3726-3749 |
| 7 | `<<` `>>` | left | `BinaryNode` | 3814-3823 |
| 8 | `+` `-` | left | `BinaryNode` | 3825-3834 |
| 9 | `*` `/` `%` | left | `BinaryNode` | 3836-3845 |
| 10 | prefix `!` `~` `-` `+` | right | `UnaryNode` | 3847-3857 |
| 11 | postfix `(` `)` call, `.` member, `[` `]` index, `++` `--` | left | `CallNode`, `MemberAccessNode`, `IndexNode`, `PostIncrementNode` | 3870-4164 |
| 12 | primary | — | see 7.4 | 4166-4452 |

Note the **`??` / `?:` interaction**, which is not the usual "ternary lowest" arrangement:

```cpp
AstNodePtr parseExpression(){
    AstNodePtr cond = parsePipePipe();
    while (match(TokenType::NullCoalescing)) {          // ?? binds tighter than ?:
        int opLine = current().line;
        AstNodePtr right = parsePipePipe();             // RHS is *not* a full expression
        cond = std::make_shared<NullCoalesceNode>(cond, right, opLine);
    }
    if (match(TokenType::Question)){
        AstNodePtr thenExpr = parseExpression();
        eat(TokenType::Colon);
        AstNodePtr elseExpr = parseExpression();
        return std::make_shared<TernaryNode>(cond, thenExpr, elseExpr);
    }
    return cond;
}
```
— `Parser.h:3652-3669`

Consequences: `a ?? b ? c : d` = `(a ?? b) ? c : d`; `a ?? b ?? c` is left-associative; the `??`
right operand cannot itself be a ternary without parentheses; `a ? b : c ?? d` parses because the
else-branch is a full `Expression`.

`is` special cases (`Parser.h:3735-3742`):

```
IsTest ::= Expression 'is' 'null'          -- IsNullNode
         | Expression 'is' TypeName        -- IsNode
```

`in` is a normal binary operator at comparison level (`1 in [1,2]`, `"a" in dict`), lowered to
`vox_in`.

**There is no assignment operator in the expression grammar** and no `++`/`--` prefix
(`++i` is a syntax error in every position). Assignment only exists in the statement forms of
§6.10 and the assign-expression of §4.4.

### 7.2 Grouping, tuples, casts, assign-expressions

```
ParenExpr ::= '(' AssignExpr
            | '(' TypeName ')' PostfixExpr        -- (T)expr cast; lookahead + rollback
            | '(' Expression ( ',' Expression )+ ')'   -- tuple / array literal
            | '(' Expression ')'                  -- grouping
```

`Parser.h:4397-4446`. The `(` branch must speculate: try `parseTypeName()` then `)`; if the type
parse throws, **rewind and re-parse as an expression** (`Parser.h:4403-4424`). In TypeScript,
prefer a non-throwing `tryParseType` that restores the position on failure.

A cast binds like a unary operator over a *postfix* expression:
`(int)x.y` ⇒ `(int)(x.y)`; `(List<int>)t[0]` ⇒ `((List<int>)t)[0]` because the outer
`parsePostfix` continues over the cast node.

`(a)` is plain grouping; `(a, b)` is an `ArrayLiteralNode` (the tuple value, `AstNodes.h:1503`);
`(a = 1; a)` is an `AssignExprNode`.

### 7.3 Postfix chain

`parsePostfix(node)` → `Parser.h:3870-4164`; loops until no postfix applies.

| Form | Grammar | Notes |
|---|---|---|
| call | `PostfixExpr '(' ArgList? ')'` | `Arg` may be positional, `name = expr` (named), `ref expr`, an implicit lambda `(…) => …`, or an assign-expression |
| generic call | `PostfixExpr '<' TypeName (',' TypeName)* '>' '(' ArgList? ')'` | Only taken if a lookahead over the `<…>` sees **only** type-ish tokens and the matching `>` is followed by `(` (`Parser.h:4012-4059`). Otherwise `<` stays a comparison |
| member | `PostfixExpr '.' Ident` | The lexer has no `::`; `.` covers namespaces, classes, enums, fields, methods |
| index | `PostfixExpr '[' Expression ']'` | **Exactly one index expression.** `a[i, j]` and `a[1:3]` are not in V1.7.0 |
| postfix inc/dec | `PostfixExpr '++'` \| `PostfixExpr '--'` | Only once (`i++++` → error); produces `PostIncrementNode` |

The generic-call lookahead is worth porting verbatim, because getting it wrong breaks
`while (i < n)`:

```cpp
} else if (check(TokenType::Less)){
    std::size_t i = 1;
    int depth = 1;
    bool ok = true;
    while (_pos + i < _tokens.size() && depth > 0){
        TokenType t = _tokens[_pos + i].type;
        if (t == TokenType::Less) depth++;
        else if (t == TokenType::Greater) depth--;
        else if (t == TokenType::Shr) depth -= 2;
        else if (t == TokenType::END) { ok = false; break; }
        else if (t == TokenType::Identifier || t == TokenType::Dot
                || t == TokenType::Comma || t == TokenType::LBracket
                || t == TokenType::RBracket || t == TokenType::Amp
                || isTypeKeyword(t) || isContainerStart(t)){ /* ok */ }
        else { ok = false; break; }
    }
    if (ok && depth == 0 && _pos + i < _tokens.size()
        && _tokens[_pos + i].type == TokenType::LParen){ …generic call… }
    else { break; }   // 不是泛型调用，当小于号处理
}
```
— `Parser.h:4012-4059`

`ArgList` (`parseArgument`, `Parser.h:5254-5400`) tries, in order:

1. `'(' … ')' '=>'` — **implicit lambda**, parameter types inferred from the callee's parameter
   type. Requires a known expected function type; otherwise
   `cannot infer lambda parameter types from context; use explicit type like 'int(int x) => x * x'`.
   A context type of `any` makes all inferred types `any`. Body may be a block or a single
   expression (single-expression form requires a non-`void` return type).
2. `ref Expression` — by-reference argument (`RefArgNode`); must be an lvalue
   (`ref argument must be an lvalue (variable, member, index, or self)`).
3. assign-expression (§4.4).
4. `Ident '=' Expression` — **named argument** (`NamedArgNode`). Only a bare identifier can be the
   name (`self.x = 1` is not a named argument).
5. plain `Expression`.

Named arguments are matched by parameter name at resolution time
(`resolveCallParams`, `Parser.h:6237-6440`; `resolveNewParams`, `5892-6070`):

* positional args fill non-named parameters in order;
* named args fill by name;
* omitted parameters fall back to their default value;
* positional-only parameters reject a named argument
  (`'f' parameter 'x' is positional-only`);
* keyword-only parameters require a name (`'f' missing required kw-only argument 'x'`);
* a missing required parameter is `'f' missing required argument 'x'`;
* variadic parameters absorb the remaining positional args.

**Constructor-call heuristic** (`Parser.h:3875-3915`): `Foo(args)` where `Foo` is a known class,
not a local variable, and has no same-named function, is parsed as `new Foo(args)` and a **warning**
is emitted: `Instantiating class 'X' without 'new'. If there is a same-named function, this will be
resolved as a function call. Please use 'new X()' to be safe.` This is context-dependent — for the
LSP, parse it as a call and let the analyzer reinterpret it, or reproduce the same conditions.

**`<` ambiguity**: `a < b` vs `f<int>(x)`. The lookahead above plus the requirement that `(` follows
the closing `>` distinguishes them.

**`[` ambiguity**: `a[i]` is index; a statement cannot start with `[` (that would be a list
literal), so `[1,2][0];` is not a statement.

### 7.4 Primary expressions

`parsePrimary()` → `Parser.h:4166-4452`, in the order tested:

| Form | Grammar | AST |
|---|---|---|
| integer | `Number` | `NumberNode(value, rawText)` |
| float | `FloatLiteral` | `FloatNode(value, isFloat32)` |
| identifier | `Ident` | `VariableNode` / `SelfNode` / `OtherNode` / `SuperNode` / enum-member `MemberAccessNode` / lambda |
| `self` | `'self'` | `SelfNode` (`isAppendSelf` inside `Append`) |
| `other` | `'other'` | `OtherNode` — only inside `Append class`, else `'other' can only be used inside 'Append class' block` |
| `super` | `'super'` | `SuperNode` — only inside a class with a base, else `'super' can only be used inside a class with a base class` |
| boolean | `'true'` \| `'false'` | `BoolNode` |
| null | `'null'` | `NullNode` |
| string | `StringLiteral` | `StringNode` (interpolation already desugared) |
| char | `CharLiteral` | `CharNode` |
| `new` | `'new' QualifiedName GenericArgs? '(' ArgList? ')'` | `NewNode` |
| `typeof` | `'typeof' '(' Expression ')'` | `TypeofNode` |
| functional cast | `PrimitiveType '(' Expression (',' Expression)? ')'` | `CastNode` with optional `extra` |
| container construct | `ContainerType GenericArgs '(' Expression (',' Expression)* ')'` | `CastNode` |
| list literal | `'[' ( Expression (',' Expression)* )? ']'` | `ListLiteralNode` |
| dict literal | `'{' ( Expression ':' Expression (',' Expression ':' Expression)* )? '}'` | `DictLiteralNode` |
| parenthesised | see §7.2 | |
| lambda | `TypeName '(' LambdaParamList ')' '=>' 'ref'? ( Block \| Expression )` | `LambdaNode` |

`new` details (`Parser.h:4260-4312`):

* The class name may be dotted and is alias-expanded (`new window.ui.Button()`), may carry generic
  arguments (`new Box<int>(1)`), and the call parentheses are **mandatory**.
* `new` requires `(` immediately (after optional generics); `new Foo;` is a syntax error.
* `Expected class name after 'new'`.

Lambda details (`parseLambda`, `Parser.h:2285-2427`):

```
LambdaParamList ::= ( LambdaParam ( ',' LambdaParam )* )?
LambdaParam     ::= 'const'? TypeName Ident? ( '->' ConstraintSet )?
```

Three accepted parameter spellings (all detected by lookahead, `Parser.h:2292-2373`):

1. `T name` — ordinary typed parameter;
2. `T(name)` — sugar when the token after `(` … `)` is an identifier that is **not** a known type;
3. `name` — a naked identifier (not a known type) defaults to `any`.

A parameter with no name gets a synthetic name `_0`, `_1`, ….

The lambda body is either a block (`=> { … }`) or a single expression (`=> expr`, which requires a
non-`void` return type: `single-expression lambda requires a non-void return type; use
'void(...) => { ... }' for a void lambda`). `=> ref` marks capture-by-reference and triggers the
parser's heap-capture rewrite of captured locals.

`isLambdaAhead()` (`Parser.h:1299-1336`) is the guard: it only fires when the current token is a
type keyword/container keyword, or an identifier that is a **known class/interface/template
parameter**. So `Foo(x) => …` is only a lambda if `Foo` was already declared. A cold-start LSP
should treat `Ident '(' … ')' '=>'` as a lambda regardless.

`isLambdaAhead()` also requires the matching `)` to be followed by `=>` (not `→`/`->`).

### 7.5 Things that are *not* expressions

| Written | Result |
|---|---|
| `x = y` in expression position | syntax error (use `(x = y; x)` or an assignment statement) |
| `++x` / `--x` | syntax error (`Expected expression, but encountered '++'`) |
| `a += b` in expression position | syntax error |
| `await t`, `async`, `yield` | `EXT`: identifiers in V1.7.0 (syntax error where an operator is expected) |
| `a[1:3]`, `a[:]`, `a[::-1]`, `a[i,j]` | `EXT` slicing only; `NORM` = syntax error |
| `[x; int x in xs]` | `EXT` comprehension only |
| `tuple<int,string> t = (1,"a")` | `EXT` tuple type only |
| `a is not B` | syntax error (`is not` is not an operator) |
| `x?.y`, `x!.y` | syntax error |
| `f<T>` without `(` | `<` is treated as less-than; usually a syntax error later |
| `new T` without `()` | syntax error |
| `s!` | syntax error |

---

## 8. Doc comments

### 8.1 Exact forms

| Form | Spelling | Emitted? | Purpose |
|---|---|---|---|
| line | `// …` to end of line | skipped | ordinary comment |
| block | `/* … */` | skipped | ordinary comment |
| doc | `/- … -/` | skipped | **documentation comment** |

`lexer.h:597-621`. Nothing else: no `///`, no `/** */`, no `#!`, no `--[[ ]]`.

### 8.2 Attachment

**The reference parser does not attach doc comments to anything.** `skipSpace` discards `/- … -/`
like any other comment, `TokenType::Comment` is never emitted, and no AST node has a doc field
(`Attribute` is the only annotation storage, `AstNodes.h:1016-1020`). There is **no structure**:
the body is free text.

In practice the stdlib uses `/-` for module- and function-level documentation, and by convention the
first `/- … -/` before a declaration documents it:

```vox
/-                                     // ← Lib/Code/asyncio.v:37
Kick off a background job and give back a Task you can wait on.
Args:
 - fn (any): the function or lambda to run in the background
Returns:
 - Task<T>: a handle whose value arrives later
-/
template <typename T>
Task<T> run(any fn) { … }
```

Recommended LSP algorithm (independent of the parser):

1. Lex comments as trivia, keeping `start`/`end`, `style`, `body`, `doc = style === 'doc'`
   (already implemented in `src/lexer/token.ts`).
2. A `/- … -/` comment is a **doc comment**; `//` and `/* */` are not.
3. Attach the nearest preceding doc comment to the item whose first token starts after the comment
   ends, if the gap contains at most one blank line (and no other declaration/comment in between).
   This matches how the stdlib is written.
4. A doc comment before the first item, or before the first `using`, is a **module doc**.
5. No parsing of the body is required. Optionally recognise the *conventional* sections seen in the
   stdlib: a one-line summary, then `Args:`/`参数：` with ` - name (type): …` bullets, then
   `Returns:`/`返回：`. Do not hard-fail if absent.

---

## 9. Error recovery and diagnostics

### 9.1 What the reference compiler does

* Every failure throws `CompileError` (`exception.h:53-80`) with
  `kind` (an `EX_*` index), `message`, `path`, `code` (the source line, tabs expanded to 4 spaces),
  `line` (1-based), `caretCol` (0-based, `-1` = none), `caretLen`, `caretHint`.
* `main` catches it and prints (`main.cpp:231-240`) via `Exception::exception()`
  (`exception.h:37-45`), which in **V1.7.0** produces three lines and **no caret**:

```
Traceback:
  File <path> line <N>
    <source line>
<Kind>Exception: <message>
```

  The shipped 2.1.0 binary is a newer build and **adds an ANSI-coloured caret line** between the
  source line and the message, drawn from `caretCol`/`caretLen` (and appended `caretHint`):

```
Traceback:
  File <path> line <N>
    <source line>
    ^~~~~
<Kind>Exception: <message>
```

* `kind` maps to a name via `variables.cpp:3-8`:
  `NameException`, `IndexException`, `IndexOutException`, `TypeException`, `SyntaxException`,
  `ZeroDivisionException`, `ValueException`, `ArgumentException`, `FileNotFoundException`,
  `PermissionException`, `IOException`, `MemoryException`.
* **Parsing stops at the first error.** No recovery, no second error, no error nodes.

For the LSP: emit a `Diagnostic` with `source: "vox"`, `code: <Kind>Exception`, the message text,
and a range built from `caretCol`/`caretLen` **or better** from the token you actually errored on
(the compiler's caret math is unreliable after tabs and inside interpolations).

### 9.2 Diagnostic catalogue (messages the LSP should mirror)

`eat(tt)` produces the generic shape
`Expected '<spelling>', but encountered '<found>'`, where `<found>` is the offending token's
spelling and, for identifiers, `identifier '<name>'` (so the message can contain nested quotes:
`Expected ';', but encountered 'identifier 'foo''`) — `Parser.h:1070-1083`.

| Situation | Kind | Message (template) | Parser.h |
|---|---|---|---|
| generic token mismatch | `EX_SYNTAX` | `Expected '<T>', but encountered '<F>'` (+ caret hint `expected '<T>' here`) | 1080-1082 |
| generic `>` mismatch | `EX_SYNTAX` | `Expected '>', but encountered '<F>'` | 1099-1101 |
| top-level junk | `EX_SYNTAX` | `Expected declaration, assignment, expression, class, or 'using', but encountered '<F>'` | 284-288 |
| statement junk | `EX_SYNTAX` | `Expected statement, but encountered <T>` | 3473-3477 |
| expression junk | `EX_SYNTAX` | `Expected expression, but encountered '<T>'` | 4448-4450 |
| missing `;` after expression stmt | `EX_SYNTAX` | `Expected ';' at the end of this statement, but encountered '<T>'` (+ `(hint: did you forget a ';' at the end of the previous line?)`) | 4700-4739 |
| missing `;` after var decl | `EX_SYNTAX` | `Expected ';' after variable declaration, but encountered <T>` + hint | 4909-4916 |
| missing identifier after type | `EX_SYNTAX` | `Expected identifier after type` / `Expected identifier after type 'T'` | 4457-4459, 4776-4778 |
| missing type | `EX_TYPE` | `Expected type name` | 1559 |
| bad name after `.` | `EX_SYNTAX` | `Expected identifier after '.'` | 4062 |
| attributes | `EX_SYNTAX` | `Expected declaration after attributes`; `Expected attribute name after '@'` | 125, 5456 |
| `modify` misuse | `EX_SYNTAX` | `Expected function declaration after 'modify'` | 145 |
| `template` misuse | `EX_SYNTAX` | `Expected 'typename' in template parameter list`; `Expected template parameter name`; `Expected class, struct, or function after 'template<...>'` | 4752-4759, 172-174 |
| `CanAppend`/`Append`/`abstract` prefix | `EX_SYNTAX` | `Expected 'class' after 'CanAppend'` / `…'Append'` / `…'abstract'` | 186, 195, 220 |
| `using` | `EX_SYNTAX` | `Expected ';' after 'using'`; `Expected module name after 'using'` | 1604, 1620 |
| `using` resolution | `EX_FILE_NOT_FOUND` | `Cannot find module '<m>'` | 1987 |
| namespace | `EX_SYNTAX` | `Expected namespace name`; `Expected declaration in namespace` | 2004, 2043 |
| namespace var/func | `EX_SYNTAX` | `Expected name` | 2023 |
| extern | `EX_SYNTAX` | `Expected function name in extern block` / `Expected function name after 'extern'` | 2196, 2210 |
| class header | `EX_SYNTAX` | `Expected class name`; `Expected base class name` | 2434, 2483 |
| class member | `EX_SYNTAX` | `Expected member name in class body`; `Expected field name after ','` | 2704, 2881 |
| class duplicates | `EX_NAME` | `class 'X' is already declared as '…'`; `cannot 'Append' to class 'X': it is not declared as 'CanAppend'` | 2442-2461 |
| interface/abstract | `EX_TYPE` | `Interface 'X' cannot have fields`; `Interface method 'm' cannot have a body`; `abstract method 'm' must not have a body`; `Class 'X' does not implement interface method 'I.m()'` | 2910-2922, 2823-2826, 1142-1145 |
| inheritance | `EX_TYPE` | `Class 'X' can inherit from at most one class; multiple inheritance is only allowed with interfaces` | 2937-2941 |
| `override` | `EX_TYPE` | `method 'X.m()' is marked 'override', but no method with that name exists in any base class` | 740-745 |
| member name == class | `EX_NAME` | `member name 'X' conflicts with the class name. … Use '_init_' for constructors instead.` | 2709-2715 |
| ctor/dtor | `EX_TYPE` | `constructor cannot be declared const`; `destructor cannot be declared const`; `X._del_() must take 0 parameters`; `X._del_() must return 'void'` | 2790-2818 |
| magic methods | `EX_TYPE` | `X._bool_() must return 'bool', got 'T'` etc. | 9836-9933 |
| params | `EX_SYNTAX` | `Expected parameter name` | 2987 |
| constraint | `EX_SYNTAX` | `Expected constraint class name after '->'` | 4806 |
| `foreach` | `EX_SYNTAX`/`EX_NAME` | `Expected variable name in foreach declaration`; `Expected variable name in foreach 'in' clause`; `Expected 'in' after variable name 'x'`; `'x' was not declared in foreach`; `variable 'x' declared in foreach but has no 'in' clause` | 3160-3211 |
| `do` | `EX_SYNTAX` | `Expected 'while' after 'do' block` | 3332 |
| `try` | `EX_SYNTAX` | `Expected exception type in catch`; `try must have at least one catch or finally` | 3369, 3399 |
| `switch` | `EX_SYNTAX` | `Expected 'case' or 'default' in switch body` | 3564-3566 |
| `with` | — | (no dedicated message; falls through to expression errors) | 3575-3619 |
| `signal` | `EX_SYNTAX`/`EX_NAME` | `Expected signal name after 'signal'`; `signal 'X' is already declared`; `signal 'X' conflicts with an existing function / class / variable` | 3627-3642 |
| `enum` | `EX_SYNTAX` | `Expected enum name after 'enum'`; `Expected enum member name`; `Expected integer value in enum member` | 3756-3782 |
| `raise` | `EX_TYPE`/`EX_NAME` | `Expected exception name after 'raise'`; `'X' is not a known exception type` | 2230, 2245 |
| `new` | `EX_SYNTAX`/`EX_NAME` | `Expected class name after 'new'`; `class 'X' is not defined`; `cannot instantiate abstract class 'X'`; `cannot instantiate interface 'X'` | 4263, 7212-7220 |
| `self`/`super`/`other` misuse | `EX_SYNTAX` | `'other' can only be used inside 'Append class' block`; `'super' can only be used inside a class with a base class` | 4212-4255 |
| `is` | `EX_NAME` | `unknown type 'T' in 'is'` | 7200 |
| calls | `EX_ARGUMENT` | `'f' parameter 'x' is positional-only`; `'f' missing required argument 'x'`; `'f' missing required kw-only argument 'x'` | 6409-6424 |
| decorators | `EX_TYPE` | `decorator 'X' (used on 'Y') must be declared with 'modify' keyword` | 9084-9087 |
| `return` | `EX_TYPE` | `void function cannot return a value`; `function 'f' declared to return 'T' must return a value` | 9642, 2073-2075 |
| `const` misuse | `EX_TYPE`/`EX_VALUE` | `Function cannot be const`; `cannot assign to const variable 'x'`; `cannot call non-const method 'm' on a const X` | 4783, 8826, 8845+ |
| loops | `EX_SYNTAX` | `'break' outside of loop or switch`; `'continue' outside of loop` | 9552-9559 |
| `main` | `EX_NAME` | `'main' is a reserved entry point in Vox. …` | 4787-4790 |
| missing stdlib | `EX_SYNTAX` | `missing 'using Code;' …` | 769-773 |

Warnings (`warn()`, `Parser.h:9960-9965`, printed as `warning: <msg>`) that the LSP should publish
with `severity: Warning`:

* `'x' is never used` (unused local/global) — `Parser.h:7488`
* `unreachable code` — `Parser.h:7773`
* `Instantiating class 'X' without 'new'. …` — `Parser.h:3890`
* `multi-variable 'foreach' variable … has non-nullable type …` — `Parser.h:3228`
* `friend 'x' in class 'Y' names neither a member nor an Append method — it's a no-op` — `Parser.h:619`
* `cannot verify 'ref' consistency for 'f' — function signature unknown` — `Parser.h:7023`

### 9.3 The missing-semicolon heuristic (replicate for quick fixes)

When an expression statement is not terminated, the parser inspects the *offending* token to decide
whether to blame the previous line, and places the caret at the **end of the previous token**:

```cpp
if (current().type == TokenType::END || current().type == TokenType::RBrace
    || current().type == TokenType::Using || current().type == TokenType::KwClass
    || current().type == TokenType::KwStruct || current().type == TokenType::KwEnum
    || current().type == TokenType::KwReturn || current().type == TokenType::KwIf
    || current().type == TokenType::KwFor || current().type == TokenType::KwWhile
    || current().type == TokenType::KwDo || current().type == TokenType::KwForeach
    || current().type == TokenType::KwBreak || current().type == TokenType::KwContinue
    || current().type == TokenType::KwTry || current().type == TokenType::KwSwitch
    || current().type == TokenType::KwWith || current().type == TokenType::KwRaise
    || isTypeKeyword(current().type) || isContainerStart(current().type)){
    hint = "did you forget a ';' at the end of the previous line?";
    caretCol = _lastToken.col + (int)_lastToken.value.size();
}
```
— `Parser.h:4703-4727`

LSP: if the unexpected token is in that set, emit the diagnostic at the **end of the previous
token** and offer a `insert ';'` code action there. This covers the overwhelming majority of
real-world syntax errors in Vox (the language has no automatic semicolon insertion).

### 9.4 Recommended recovery strategy for the TS parser

The reference abort-on-first-error behaviour is unusable in an editor. Implement:

```
// Sync sets (token kinds)
TYPE_START        = primitives ∪ { List, FinalList, Dict, FinalDict } ∪ { Identifier }
DECL_START        = { const } ∪ TYPE_START
STMT_START        = { return, raise, for, foreach, if, while, do, try, switch, with,
                      break, continue } ∪ DECL_START ∪ { self, super, other }
TOP_START         = STMT_START ∪ { @, modify, template, using, class, struct, interface,
                                   namespace, extern, enum, signal, CanAppend, Append, abstract }
MEMBER_START      = { @, public, private, protected, signal, friend, static, override,
                      abstract, const } ∪ TYPE_START
CASE_START        = { case, default }
```

Recovery rules:

| Context | On error | Stop skipping at |
|---|---|---|
| top level | report, then skip | `TOP_START` at brace depth 0, or EOF |
| statement list | report, skip to end of statement | `;` (consume), `}`, `CASE_START`, or `STMT_START` at depth 0 |
| class body | report, skip member | `;` (consume), `}`, or `MEMBER_START` |
| expression | report, insert `ErrorExpr`, skip | `;` `,` `)` `]` `}` at depth 0, or an operator that can continue |
| parameter list | report, skip param | `,` (consume) or `)` |
| `switch` arm | report | `CASE_START` or `}` |
| `(` `[` `{` unclosed | report at EOF/`}` | never consume past the enclosing closer |

Mandatory guards:

1. **Always make progress.** If a recovery loop consumed 0 tokens, force `advance()` (otherwise the
   parser hangs — the most common bug in hand-written recovery).
2. **Depth tracking** for `()`, `[]`, `{}` while skipping, so a `}` belonging to an outer construct
   is not swallowed.
3. **Limit cascades**: after an error in a statement, suppress further diagnostics on the same line
   (`errorLine === previousErrorLine`).
4. **Never throw.** `parseType`/`parseExpression` should return `ErrorExpr`/`ErrorType` nodes so
   that enclosing constructs still complete. This is essential for editor scenarios like typing
   `int x =` at end of file.
5. **Bridge unmatched braces**: on `}` when a statement was expected and the current construct has
   no open `{`, consume it and emit `Unexpected '}'` rather than failing the whole function.

### 9.5 Error nodes to introduce

`ErrorStmt`, `ErrorExpr`, `ErrorType`, `ErrorMember` — each holding the consumed token range and the
message. Downstream analysis must treat them as "unknown" (type `any`) and suppress cascading
type errors.

---

## 10. Documentation / parser / binary discrepancies

The three sources disagree in several places. **`Parser.h` is normative for this project**
(per the task brief). The shipped `vox.exe` 2.1.0 binary is a *different build*: it has features
`Parser.h` lacks (slicing, comprehensions, tuples, `async`) and lacks features `Parser.h` has
(nested functions). Probes were run against `D:\VoxCompiler_2.1.0\vox.exe`; results are in §11.4.

| # | Construct | Docs | `Parser.h` V1.7.0 | Shipped `vox.exe` 2.1.0 | Recommended LSP stance |
|---|---|---|---|---|---|
| 1 | Slicing `a[start:end:step]` | yes (2.0.0) | **no** — `[` takes one expression | **yes** (`a[:2]`, `a[1:]`, `a[:]`, `a[::2]`, `a[::-1]`, `a[4:1:-1]` all parse) | **Accept** as `SliceExpr` (EXT). Required for 2.1.0 code. |
| 2 | Multi-index `a[i, j]` | no | no | **no** (`Expected ']'`) | Reject. |
| 3 | Tuple type `tuple<T,…>` / `tuple[T,…]` | yes (2.0.0) | **no** (`tuple` is not a keyword) | **yes** | **Accept** as a type (`TupleType`). **Required**: the stdlib uses `tuple[int,int,int]` (`Lib/Code/_init_.v:326`). |
| 4 | Tuple literal `(a, b)`; `(a,)` | yes | `(a,b)` → `ArrayLiteralNode`; `(a,)` → parse error (no trailing comma) | `(a,b)` and `(a,)` parse | Accept `(a,b)`; treat `(a,)` as a 1-tuple (EXT). |
| 5 | List comprehension `[expr; T x in xs when … while …]` | yes (2.0.0) | **no** | **yes** (incl. `(int x, y; …)` shared-type form) | **Accept** as `ComprehensionExpr` (EXT). |
| 6 | `async` functions / `await` | yes (2.0.0) | **no** (identifiers) | **yes** | Accept `['async'] ReturnType …` and prefix `await` as EXT. |
| 7 | `@reactive` on a variable | yes (2.0.0) | parses, **attribute discarded** (`VariableDeclNode` has no attributes) | parses | Keep the attribute, attach it to the declaration; use it for semantic highlighting. |
| 8 | `@reactive` on a parameter | yes (2.0.0) | **no** (`@` not allowed in params) | not verified | Tolerate `@name` before a parameter type (EXT), don't hard-fail. |
| 9 | `@signal` | (task brief) | **no** — `signal` is a keyword, so `@signal` → `Expected attribute name after '@'` | same | Not a thing; diagnose and suggest `signal name(...);`. |
| 10 | Assign-expr with declarations `(int c = 1; c)` | yes (2.1.0) | **no** | **yes** | Accept in `AssignExpr` (EXT). |
| 11 | `const ref T` parameter order | yes (both orders) | only `ref const T`; `const ref T` → `Expected type name` | both orders parse | Accept both (EXT-free: the LSP should not error). |
| 12 | Nested functions `T name(…) { … }` | Basic Syntax mentions lambdas only | **yes** | **no** (`Expected ';', but encountered '('`) | **Accept** (normative; V1.7.0 is authoritative here). |
| 13 | `namespace` contents | docs table lists structs, interfaces, abstract classes, enums | only `class`, `namespace`, `extern`, `signal`, var/func | same: `enum`, `abstract class`, `struct` and `modify` all fail with `Expected declaration in namespace` (probed) | Follow `Parser.h`: error on the other forms, but recover at the next item. |
| 14 | "`using Code;` must be the first line" | yes | anywhere, but must be present | same | Warning only, and only when absent. |
| 15 | `switch` `when is int` | docs say `when int` ≡ `when is int` | only the bare-type form works | same | Reject `when is int`; suggest removing `is`. |
| 16 | `enum E { A, }` trailing comma | — | **no** (`Expected enum member name`) | **yes** (probed, AST produced) | Accept it (or recover with a quick fix); do not hard-error. |
| 17 | Magic `_with_` | docs table says `_del_`/`_with_` take no params | `_startWith_`/`_endWith_` are used; `_with_` is not special | — | Document `_startWith_`/`_endWith_`; treat `_with_` as a normal method. |
| 18 | `foreach` multi-var non-nullable | warns | warns | — | Same warning. |
| 19 | `using x.*` | not documented | **yes** (`importAll`) | — | Support. |
| 20 | `using path as alias` | not documented, not implemented | **no** (concatenated into the path) | **no** (`Cannot find module`) | Reject with a clear message; aliases come from the last path segment automatically. |
| 21 | `struct` | yes | flag only, same grammar as class | — | Same. |
| 22 | `main` function | — | error | — | Same error + quick fix "move to top level". |

**Recommended overall stance for the LSP:** implement the **union** — `Parser.h` grammar plus the
`EXT` constructs of rows 1, 3, 4, 5, 6, 8, 10, 11 — because real 2.1.0 source (including the
bundled stdlib) uses them. Mark EXT nodes with a flag so analysis can degrade gracefully, and keep
them out of any strict "reference grammar" test suite.

### 10.1 Extension grammar (implement these, flagged as `EXT`)

```
SliceSuffix   ::= '[' SlicePart? ':' SlicePart? ( ':' SlicePart? )? ']'
SlicePart     ::= Expression

TupleType     ::= 'tuple' ( '<' TypeName ( ',' TypeName )* '>'
                          | '[' TypeName ( ',' TypeName )* ']' )
TupleLiteral  ::= '(' Expression ',' ( Expression ( ',' Expression )* )? ')'

CompExpr      ::= '[' Expression ';' CompClause ( ',' CompClause )* CompGuard* ']'
CompClause    ::= TypeName Ident | Ident
CompGuard     ::= 'when' Expression | 'while' Expression
CompShared    ::= '[' Expression ';' '(' CompDecl ( ',' CompDecl )* ';'
                                        CompIn ( ',' CompIn )* ')' CompGuard* ']'
CompDecl      ::= TypeName Ident | Ident
CompIn        ::= Ident 'in' Expression

AsyncFunc     ::= 'async' TypeName Ident ParamList ( ';' | Block )
AwaitExpr     ::= 'await' UnaryExpr            -- prefix, same level as '!' '~' '-' '+'
ParamAttr     ::= '@' Ident                    -- e.g. '@reactive int p'
```

Implementation rules:

* **Slice vs index**: a `:` anywhere at bracket depth 0 inside `[ … ]` makes it a slice. All three
  parts are optional; `a[]` is invalid; `a[i, j]` is invalid (the binary confirms).
  Negative literals are ordinary unary-minus expressions.
* **Tuple**: `(x)` is a group, `(x, y)` is a 2-tuple, `(x,)` is a 1-tuple. A trailing comma with a
  single element is the only way to write a 1-tuple. `tuple<>` should be rejected.
* **Comprehension**: the leading `;` separates the element expression from the clauses. Clauses are
  `Type name in iterable`, comma separated; a clause whose type is omitted shares the previous type.
  `when` = filter (continue), `while` = truncation (break); `when` must precede `while`, but the
  binary accepts either order, so be lenient. The parenthesised shared-type form carries its own
  `;` and `in` clauses; the docs show one example with an extra `;` before `when` — accept it.
* **`async`**: immediately before the return type of any function form (top level, class method,
  nested). `await` is a prefix unary operator; it may appear anywhere an expression may (the
  compiler later enforces "only inside `async` functions").
* **`@attr` parameter**: parse an attribute list before the parameter's `ref`/`const`/type and keep
  it on the parameter. `@reactive T p` behaves like `ref Reactive<T> p`.

---

## 11. Appendices

### 11.1 Production → implementation index

| Production | Function | Parser.h |
|---|---|---|
| Program / top-level dispatch | `parse` | 66-290 |
| class-name prescan | `prescanClassNames` | 44-64 |
| AttributeList | `parseAttributes` | 5449-5501 |
| TemplatePrefix | `parseTemplatePrefix` | 4743-4769 |
| UsingDecl | `parseUsing` / `processImport` | 1591-1666 / 1935-1989 |
| Module path resolution | `findFile` / `findInitFiles` | 1358-1416 |
| NamespaceDecl | `parseNamespace` | 2000-2048 |
| ExternDecl | `parseExtern` | 2182-2219 |
| EnumDecl | `parseEnum` | 3751-3812 |
| SignalDecl | `parseSignal` | 3622-3649 |
| ClassDecl / Struct / Interface / CanAppend / Append | `parseClass` | 2430-2946 |
| TypeName | `parseTypeName` | 1419-1574 |
| Declaration | `parseDeclaration` | 4772-4796 |
| Variable declaration | `parseVariableDeclaration` | 4873-4919 |
| Function declaration | `parseFunctionDeclaration` | 5038-5111 |
| ParamList | `parseParamList` | 2949-3005 |
| ConstraintSet | `parseConstraint` | 4800-4849 |
| Initializer | `parseInitializerExpr` | 5232-5252 |
| Argument | `parseArgument` | 5254-5400 |
| Assign-expression | `looksLikeAssignmentPrefix` / `tryParseAssignExpr` | 5115-5160 / 5165-5227 |
| Block | `parseBlockInto` | 3007-3013 |
| Body (block or single stmt) | `parseBlockOrStatementInto` | 3016-3026 |
| Statement | `parseStatementInto` | 3407-3479 |
| For | `parseFor` | 3095-3125 |
| Foreach | `parseForeach` | 3127-3266 |
| If | `parseIf` | 3269-3299 |
| While | `parseWhile` | 3302-3321 |
| Do-while | `parseDoWhile` | 3324-3349 |
| Try | `parseTry` | 3352-3405 |
| Switch | `parseSwitch` | 3482-3572 |
| With | `parseWith` | 3575-3619 |
| Raise | `parseRaise` | 2222-2282 |
| Nested function | `startsNestedFunction` / `parseNestedFunction` | 3029-3062 / 3065-3092 |
| Simple statement | `parseSimpleStatement` | 4494-4588 |
| Expression statement | `parseExpressionStatement` | 4591-4740 |
| Expression | `parseExpression` | 3652-3669 |
| `\|\|` … `&` binops | `parsePipePipe` … `parseAmp` | 3671-3724 |
| Comparison / `is` / `in` | `parseComparison` | 3726-3749 |
| Shifts | `parseShift` | 3814-3823 |
| Additive | `parseAdditive` | 3825-3834 |
| Multiplicative | `parseMultiplicative` | 3836-3845 |
| Unary | `parseUnary` | 3847-3857 |
| Postfix / calls / member / index | `parsePostfix` | 3870-4164 |
| Primary / literals / new / casts / lambdas | `parsePrimary`, `parseLambda` | 4166-4452, 2285-2427 |
| Declaration lookahead | `startsDeclaration` | 1214-1296 |
| Lambda lookahead | `isLambdaAhead` | 1299-1336 |
| Type keyword sets | `isTypeKeyword` / `isContainerStart` | 1104-1124 |
| `>` splitting | `eatGreater` | 1085-1102 |

### 11.2 AST node reference (from `AstNodes.h`)

`AstNode` is the base (`AstNodes.h:18`). Node kinds and the fields a TS AST should keep:

| Node | Key fields | AstNodes.h |
|---|---|---|
| `NumberNode` | `value: int64`, `raw` | 213 |
| `FloatNode` | `value: double`, `isFloat32` | 308 |
| `BoolNode` / `NullNode` / `StringNode` / `CharNode` | `value` | 230 / 260 / 274 / 282 |
| `VariableNode` | `name`, `col`, `needsDeref` | 345 |
| `SelfNode` / `OtherNode` / `SuperNode` | `isAppendSelf`, `base` | 398 / 407 / 413 |
| `NamedArgNode` | `name`, `value` | 377 |
| `RefArgNode` | `expr` | 329 |
| `ListLiteralNode` | `items[]` | 422 |
| `DictLiteralNode` | `keys[]`, `values[]` | 1155 |
| `ArrayLiteralNode` | `items[]` (tuple value) | 1503 |
| `MemberAccessNode` | `object`, `member`, `namespaceAccess` | 483 |
| `IndexNode` | `object`, `index` | 521 |
| `CallNode` | `callee`, `args[]`, `templateArgs[]`, `isSignalCall`, `resolvedParams` | 654 |
| `NewNode` | `className`, `args[]` | 882 |
| `CastNode` | `typeName`, `expr`, `extra` | 914 |
| `UnaryNode` / `BinaryNode` | `op`, `operand` / `left`, `op`, `right` | 597 / 1022 |
| `PostIncrementNode` | `target`, `isDecrement` | 630 |
| `TernaryNode` | `cond`, `thenExpr`, `elseExpr` | 1788 |
| `NullCoalesceNode` | `left`, `right` | 2067 |
| `IsNode` / `IsNullNode` | `expr`, `typeName` / `expr` | 802 / 2050 |
| `TypeofNode` | `expr` | 774 |
| `AssignExprNode` | `assigns: AssignPair[]`, `finalExpr` | 550 |
| `AssignmentNode` | `name`/`target`, `value`, `isCompound`, `compoundOp`, `constraint` | 1393 |
| `VariableDeclNode` | `typeName`, `names[]`, `values[]`, `isConst`, `isGlobal`, `line` | 1241 |
| `FunctionDeclNode` | `attributes[]`, `returnType`, `name`, `subscribesTo[]`, `params[]`, `body`, `isExtern`, `isModify`, `templateParams[]` | 2155 |
| `LambdaNode` | `returnType`, `params[]`, `body`, `byRef` | 1616 |
| `NestedFunctionNode` | `returnType`, `name`, `params[]`, `body`, `byRef` | 1669 |
| `Param` (struct) | `type`, `name`, `isRef`, `isVariadic`, `isPosOnly`, `isKwOnly`, `isConst`, `defaultValue`, `constraint` | 1532 |
| `Constraint` / `ConstraintSet` | `className`, `args[]` / `items[]` | 1354 / 1373 |
| `ClassField` | `access`, `isStatic`, `isConst`, `typeName`, `name`, `init`, `constraint` | 2832 |
| `ClassMethod` | `access`, `isStatic`, `isOverride`, `isCtor`, `isDtor`, `isAbstract`, `isConst`, `hasBody`, `returnType`, `name`, `params[]`, `body`, `subscribesTo[]` | 2842 |
| `ClassSignal` | `access`, `name`, `params[]` | 2861 |
| `ClassNode` | `attributes[]`, `name`, `bases[]`, `baseIsInterface[]`, `fields[]`, `signals[]`, `methods[]`, `isStruct`, `isInterface`, `isAbstract`, `isCanAppend`, `isAppend`, `templateParams[]` | 2868 |
| `EnumNode` / `EnumMember` | `name`, `members[]` / `name`, `value`, `hasExplicitValue` | 829 / 823 |
| `NamespaceNode` | `name`, `statements[]`, `importAll`, `internalUsings[]` | 2465 |
| `ExternBlockNode` | `decls[]` | 2447 |
| `SignalDeclNode` | `name`, `params[]` | 1546 |
| `ImportNode` | `moduleName`, `resolvedPath`, `local`, `importAll` | 1468 |
| `IfNode` / `WhileNode` / `DoWhileNode` / `ForNode` / `ForeachNode` | condition/body/init/step, `vars: ForeachVar[]` | 1741 / 1828 / 1868 / 1909 / 1949 |
| `SwitchNode` / `SwitchCase` | `expr`, `cases[]` / `value`, `whenCond`, `body` | 2704 / 2698 |
| `TryNode` / `CatchClause` | `tryBody`, `catches[]`, `finallyBody` / `excType`, `varName`, `body` | 2605 / 2599 |
| `WithNode` | `typeName`, `varName`, `init`, `body` | 2776 |
| `RaiseNode` | `exceptionName`, `msg` | 2088 |
| `ReturnNode` / `BreakNode` / `ContinueNode` / `BlockNode` | expr/line/statements | 1720 / 2682 / 2690 / 1579 |
| `ProgramNode` | `statements[]`, `sourceFile`, `sourceText` | 3834 |

### 11.3 Magic methods

| Name | Signature (validated) | Trigger | Validated by `Parser.h` |
|---|---|---|---|
| `_init_` | any params; return ignored | `new T(…)` | name only (constructor) |
| `_del_` | 0 params, `void` | scope exit / `with` end | yes (2802-2819, 9839-9851) |
| `_new_` | exactly 1 param | implicit conversion to the class | yes (9852-9858) |
| `_bool_` | 0 params, returns `bool` | `if`, `&&`, `\|\|`, `!` | yes (9859-9871) |
| `_string_` | 0 params, returns `string` | `(string)obj`, `"" + obj` | yes (9872-9884) |
| `_eq_` `_ne_` `_lt_` `_le_` `_gt_` `_ge_` | 1 param of the class type, returns `bool` | comparison operators | yes (9885-9907) |
| `_add_` `_sub_` `_mul_` `_div_` `_mod_` | 1 param of the class type, returns the class type | arithmetic | yes (9908-9931) |
| `_startWith_` `_endWith_` | 0 params, `void` | `with` enter/exit | only detected (5556-5564) |
| `_index_` `_call_` `_hash_` | documented | `obj[i]`, `obj()`, `Dict` key | **no** |
| `_int_` `_char_` `_float_` `_double_` | 0 params | `(int)obj`, … | **no** |
| `_neg_` `_not_` | 0 params | `-obj`, `!obj` | **no** |

### 11.4 Probe matrix (shipped `vox.exe` 2.1.0)

Method: write `<case>.vox` into a scratch directory, run
`vox.exe run <case>.vox -v ast`, and check whether an `AST:` dump was produced (a parse+semantic
success marker). "PARSE_OK" below therefore means *the reference toolchain accepted the file*.

| Case | Source | Result |
|---|---|---|
| slice forms | `a[0:2]`, `a[:2]`, `a[1:]`, `a[:]`, `a[::2]`, `a[::-1]`, `a[4:1:-1]` | OK (7/7) |
| multi-index | `m[1, 2]` | FAIL `Expected ']'` |
| tuple type | `tuple<int,string> t = (1,"a")`, `tuple[int,string] t = (1,"a")` | OK (2/2) |
| tuple 1-elem | `(42,)` | OK |
| comprehension | `[x*2; int x in [1,2,3]]`, with `when`, with `when … while`, with `(int x, y; …)` | OK (4/4) |
| `const ref` / `ref const` param | `void f(const ref int x)`, `void f(ref const int x)` | OK (2/2) |
| assign-expr with decl | `int b = (int c = 1; c);` | OK |
| assign-expr classic | `int b = (a = 20 ; a);` | OK |
| `@reactive` var / class | `@reactive int count = 0;`, `@reactive class A{}` | OK (2/2) |
| `@signal` | `@signal int x = 0;` | FAIL `Expected attribute name after '@'` |
| `weak` | `weak A a = null;` | FAIL `TypeException: Expected type name` |
| `async`/`await` | `async void f(){ await g(); }` | OK |
| nullable / final containers / const | `int? x = null;`, `FinalList<int>`, `const int A = 1;`, `const` field, `const` method | OK (5/5) |
| nested function | `void f(){ int g(int x){ return x; } }` | **FAIL** `Expected ';', but encountered '('` |
| `modify` in namespace | `namespace N { modify void f(){} }` | FAIL `Expected declaration in namespace` |
| `enum` in namespace | `namespace N { enum E { A } }` | FAIL `Expected declaration in namespace` |
| `abstract class` in namespace | `namespace N { abstract class B {} }` | FAIL `Expected declaration in namespace` |
| `struct` in namespace | `namespace N { struct S { public int x; } }` | FAIL `Expected declaration in namespace` |
| `enum` trailing comma | `enum E { A, }` | OK (AST produced — binary is more lenient than `Parser.h`) |
| `using … as` | `using math as m;` | FAIL `Cannot find module 'mathasm'` (tokens concatenated) |
| `when` type guard | `case 1 when int:` | OK |
| no-break switch | cases without `break` | OK |
| named args | `f(sep = "x")` | OK |
| interpolation | `$"v={a}"`, `$@"v={a}"` | OK (2/2) |
| nested-function-free features | `for(;;)`, `for(int i=0,j=1;…)`, `with(T x = …)`, `extern { }`, `namespace { }`, `interface`, `abstract class`, `CanAppend`/`Append`, `enum`, `signal`, `_init_`, `self` return | OK |

**Interpretation.** The binary is *not* a superset of `Parser.h`: it adds
slicing/tuples/comprehensions/async and removes nested functions. Neither is authoritative alone;
§10 gives the union.

---

### Document maintenance

* If the reference `Parser.h` moves to a newer revision, re-derive §2-§7 from it and update §10.
* The EXT features should be re-probed against any new `vox.exe` (`vox.exe -V` prints the version).
* Keep §1.7 in sync with `src/lexer/token.ts`; the mapping column is the contract between the
  lexer and this document.


