# Vox 2.1.0 — standard library layout, module resolution and export model

Notes prepared for the `vox_analyzer` language server. Everything below was read out of the
shipped compiler and library, not from prose documentation.

| Item | Value |
|---|---|
| Compiler CLI | `D:\VoxCompiler_2.1.0\vox.exe` (v2.1.0, 18,735,838 bytes) |
| Compiler source | `I:\cpp_code\VoxlanguageCompiler-2.1.0\Compiler V1.7.0\` (`Parser.h` 10,078 lines, `AstNodes.h`, `vox.cpp`) |
| Stdlib root | `D:\VoxCompiler_2.1.0\Lib\Code\` |
| Vox sources | **32** `.v` files · 660,568 bytes · 19,152 lines |
| Vendor tree | 467 `.h/.cpp` files · 11.07 MB (never parsed by Vox) |
| Declarations indexed | 2,025 (76 classes/structs · 352 free functions · 115 consts · 812 methods/ctors · 307 fields · 346 extern decls · 17 extern blocks) |

Line references of the form `Parser.h:1591` point at
`I:\cpp_code\VoxlanguageCompiler-2.1.0\Compiler V1.7.0\Parser.h`.

---

## 0. TL;DR for the LSP

1. A module *is* a file. There is no package manifest, no export list, no `pub`.
2. `using Code.math;` **loads one file** (`Lib/Code/math.v`) into `namespace vox_mod_Code_math`
   and registers the alias `math`. Names are **not** flattened — `math.PI` is required.
3. `using Code.math.*;` is the flat form: it additionally emits `using namespace vox_mod_Code_math;`.
4. `using Code;` is **mandatory** in every program (`Parser.h:761`), loads only `Lib/Code/_init_.v`,
   and flat-imports it. It does **not** pull in `math`, `json`, `window`, … — every sub-module is explicit.
5. A directory import resolves to `<dir>/_init_.v` (or `_init_.voxs`), fallback `<dir>/<dirname>.v`.
6. `Code.X.Y` is **invalid**; the alias is the *last* segment only (`math.`, `window.`, `ui.`),
   plus the path minus `Code.` for ≥2-segment modules (`window.ui.Button`).
7. Every top-level declaration is visible to importers; class members default to `public`.
8. Hover text lives in `/- … -/` blocks, bilingual, with `Args:`/`Returns:`/`Raises:` and
   `参数：`/`返回：`/`异常：`; ~18 of 32 files follow it consistently.

---

## 1. Module resolution

### 1.1 Search roots, in priority order

`vox.cpp:819-861` builds the list, `vox.cpp:868` passes it to the parser together with
`baseDir = <dir of the main .v file>`.

| # | Root | Source |
|---|---|---|
| 1 | directory of the file that contains the `using` | `_baseDir` (parser ctor, `Parser.h:27`); for a nested module it is the **included file's** directory (`Parser.h:1819`) |
| 2 | `-I` directories | `g_extraSearchDirs` (`vox.cpp:823`) |
| 3 | `%VOX_PATH%` entries | split on `;` (Windows) / `:` (`vox.cpp:827-846`) |
| 4 | `exeDir()` | `vox.cpp:848` |
| 5 | `exeDir()\Lib` | `vox.cpp:849` — this is what makes `Code/…` findable from `D:\VoxCompiler_2.1.0\Lib` |
| 6 | process CWD | `vox.cpp:850` |
| 7 | `.` | hard-coded fallback in `findFile`/`findInitFiles` |

List is de-duplicated with order preserved (`vox.cpp:852-861`).
Lookup itself (`Parser.h:1358`):

```cpp
for (base : [baseDir] + searchDirs + ["."])
    if (exists(base / rel) && is_regular_file) return base / rel;
return "";
```

Note the subtlety: `baseDir` is **always first**, so a user file next to `main.vox` shadows the
stdlib, and `window/voxWindowFor.h` shadows `Lib/Code/voxWindowFor.h`.

### 1.2 The exact algorithm

`parseUsing` (`Parser.h:1591`), `processImport` (`Parser.h:1935`), `inlineFile` (`Parser.h:1811`).

```
parseUsing(program):
  collectNewSignatures(program)          # everything declared ABOVE the using is visible
                                         #   inside the imported file (Parser.h:1594)
  consume "using"; collect tokens until ";"
  if last two tokens are "." "*": importAll = true; drop them
  moduleName = concatenation of token values   # dots preserved
  if moduleName == "Code": importAll = true    # special case, Parser.h:1623
  if moduleName ends with "._init_": strip it  # Parser.h:1631
  if importAll: _importAllNs += sanitize(moduleName)
  nsName = sanitize(moduleName)                # "vox_mod_" + [./\\:] -> "_"
  alias[lastSegment(moduleName)] = nsName      # Parser.h:1645
  if moduleName minus "Code." != lastSegment:  # Parser.h:1647
        alias[moduleName minus "Code."] = nsName
  _knownNamespaces += nsName
  basePath = moduleName with "." -> "/"
  processImport(program, moduleName, nsName, basePath, importAll, line)

processImport:
  if nsName already in _importedModules: return     # dedupe + cycle cut, Parser.h:1942
  for ext in [".v", ".voxs", ".h", ".hpp", ".c", ".cpp"]:      # Parser.h:1951
      f = findFile(basePath + ext)
      if f:
          if ext is .v/.voxs:  ns = NamespaceNode(nsName, importAll); program.add(ns);
                               inlineFile(ns, f)               # Parser.h:1963-1965
          else:                program.add(ImportNode(...))    # -> #include "<abs path>"
          done
  if not found:                       # directory import, Parser.h:1974
      for f in findInitFiles(basePath): # _init_.v, _init_.voxs, else <name>.v, <name>.voxs
          ns = NamespaceNode(nsName, importAll); program.add(ns); inlineFile(ns, f)
  if still not found: error "Cannot find module '<x>'" at the using line
```

`findInitFiles` (`Parser.h:1376`) checks `_init_.v` **then** `_init_.voxs` in the *first* base that
contains the directory, and only falls back to a same-named file (`expand/expand.v`) when no
`_init_` exists. A directory may therefore contribute **two** files (`.v` + `.voxs`), always in
that order.

`inlineFile` (`Parser.h:1811`) is a fresh depth-first parser instance:

* child parser gets `baseDir = dirname(file)`, the shared `_importedModules` set and the same
  search dirs;
* the child **inherits every symbol table** of the parent (`Parser.h:1825-1841`) so it can see
  what the parent already declared;
* after parsing, nested `NamespaceNode`s are **promoted to the top level** of the program
  (unless they are `importAll`, which are kept inside the parent namespace so the generated
  `using namespace` lands in the right scope, `Parser.h:1861-1869`);
* `ExternBlockNode`s are always promoted to the top level;
* all symbol tables, aliases, `_canAppendClasses`, `_appendMethods` … are merged back
  (`Parser.h:1887-1932`); child free functions get keyed as `nsName::fn`.

Code generation (`AstNodes.h:2493`): one C++ namespace per module, i.e.

```cpp
namespace vox_mod_Code_math { ... }
using namespace vox_mod_Code_math;   // only when importAll
```

and `#include "<absolute path>"` for non-Vox imports (`AstNodes.h:1491`).

### 1.3 Worked examples

| Statement (from `main.vox`) | File(s) loaded, in order | Namespace | How names are reached |
|---|---|---|---|
| `using Code;` | `Lib/Code/_init_.v`, which itself does `using debugFor; using fileFor;` → `#include debugFor.cpp`, `#include fileFor.h` | `vox_mod_Code` **+ global `using namespace`** | bare `File`, `Debug`, `range`, `writeToConsole` |
| `using Code.math;` | `Lib/Code/math.v` | `vox_mod_Code_math` | `math.PI`, `math.sqrt` |
| `using Code.math.*;` | same | same + `using namespace` | bare `PI`, `sqrt` |
| `using Code.system;` | `Lib/Code/system/_init_.v` + `#include …/system/voxSystemFor.h` | `vox_mod_Code_system` | `system.getEnv` |
| `using Code.window;` | `Lib/Code/window/_init_.v`; while parsing it: `Code` (cached), `Code.edit`, `#include window/voxWindowFor.h`, then at line 1810 `Code.window.audio`, `Code.window.ui`, `Code.window.screen` | `vox_mod_Code_window` **plus** `…_audio`, `…_ui`, `…_screen` (promoted) | `window.init`, `window.Color`; `ui.*`, `audio.*`, `screen.*` also work because those `using`s are inside `_init_.v`; `turtle` is **not** loaded |
| `using Code.window.ui;` | `Lib/Code/window/ui.v` (+ already-loaded window deps) | `vox_mod_Code_window_ui` | `ui.Button` **and** `window.ui.Button` |
| `using myMod;` (user file in `D:\proj`) | `D:\proj\myMod.v` (else `D:\proj\myMod\_init_.v`) | `vox_mod_myMod` | `myMod.add` |
| `using myMod.*;` | same | same + `using namespace` | bare `add` |
| `using ui.widgets;` | `ui/widgets.v` else `ui/widgets/_init_.v`, relative to the *including file* first | `vox_mod_ui_widgets` | `widgets.X` |
| `using debugFor;` | `Lib/Code/debugFor.cpp` → `#include` | — (no namespace) | only C++ symbols |

### 1.4 `_init_.v` and `using Code;`

* `_init_.v` is nothing but the directory's entry file. `Code.window._init_` is normalised to
  `Code.window` (`Parser.h:1631`) and both map to `vox_mod_Code_window`.
* `Lib/Code/_init_.v` declares only: `range`, `rangeReverse`, the `File` class, the `Debug` class,
  eight `exePath`/`sourcePath`/`stringToInt` style helpers and one big `extern { … }` block
  (file APIs, `writeToConsole*`, bundled-resource readers). That is the entire flat namespace you
  get from `using Code;`.
* The mandatory-import check (`Parser.h:761`) only runs for the top-level parser and only asks
  whether `vox_mod_Code` was imported — a file that does `using Code.math;` only will still fail
  with *"missing 'using Code;'"*.
* **`using Code;` does not import sub-modules.** Verified: with only `using Code;`,
  `Code.math.PI` fails with `NameException: 'math' is not defined in namespace 'Code'`.

### 1.5 User modules

* `using myMod;` → `<dir of the importing file>/myMod.v`; if absent `<dir>/myMod/_init_.v`,
  `<dir>/myMod/myMod.v`; then the global search roots (so a project can put modules under
  `%VOX_PATH%` or next to `vox.exe`).
* Dots are path separators: `using app.util;` → `app/util.v`. **Every** `.` becomes `/`, so `..`
  cannot be expressed — there is no explicit relative syntax.
* The namespace keeps case: `vox_mod_myMod`. Only `[./\\:]` and non-alnum are replaced by `_`
  (`Parser.h:1576`). Watch out: `using my_mod;` → `vox_mod_my_mod`, and two modules differing only
  in a replaced character (`my-mod` vs `my_mod`) would share a namespace.
* A user module file does **not** need `using Code;` (it is parsed as a sub-parser); it usually
  adds it anyway for its own dependencies, and that nested `using Code;` is a cache hit.
* Self-import is legal and used by the stdlib: e.g. `argparse.v:12` has `using Code.argparse;`
  so its own code can spell `argparse.X`. It terminates immediately because the namespace was
  inserted into `_importedModules` before the file was inlined (`Parser.h:1942`).

### 1.6 Dedupe, ordering, cycles

* The key is the **sanitised namespace**, not the path: `Code.window` and `Code.window._init_`
  are the same import; `Code.path` and `Code.pathlib` are not (see the duplicate-copy anomaly).
* `_importedModules.insert(nsName)` happens **before** the file is read, so
  `A → B → A` stops at the second visit with no error and no duplicate namespace. The cycle is
  simply closed; forward references inside `B` work only for the part of `A` already collected
  (because `collectNewSignatures` runs before each `using`).
* `using` may appear **anywhere**, not only at the top: `log.v:81`, `window/_init_.v:1810`,
  `json.v:29/41/84`. Processing is strictly textual depth-first.
* Duplicate `using Code.math;` twice is a no-op the second time (no re-parse, no duplicate alias).

### 1.7 C++-only imports

Extension order is `.v, .voxs, .h, .hpp, .c, .cpp`. Anything that is not `.v/.voxs` becomes an
`ImportNode`, which emits `#include "<absolute resolved path>"` and nothing else — no Vox symbols.
That is how `using voxWindowFor;` works, and why `using debugFor;` happily includes a **`.cpp`**
(there is no `debugFor.h`). `.*` on such an import appends `using namespace <lastSegment>;`.

---

## 2. Export model

### 2.1 What importers can see

| Declaration kind | Exported? | Notes |
|---|---|---|
| `class`, `struct`, `interface`, `enum` | yes | top-level only |
| free functions | yes | overloads allowed; same-signature duplicates rejected |
| `const` / top-level variables | yes | `var.isGlobal = true` |
| `extern { … }` functions | yes | visible as members of the module namespace |
| `signal name(params);` | yes | collected into `_namespaceMembers` |
| nested `namespace X { … }` | yes | becomes a nested C++ namespace, rarely used in Lib |
| class fields / methods | yes, `public` by default | see 2.4 |

There is **no** module-level `private`, no export list, no linker hiding. Everything top-level in a
module's file (and in the files it inlines) ends up inside `namespace vox_mod_<id>`, so everything
is reachable through the alias. `collectMembers` (`Parser.h:1750`) is the exact list of what the
compiler records as a namespace member: functions, classes, variables, enums, signals, extern
functions, sub-namespaces.

### 2.2 Aliases (the only way to spell a module)

| Written | `nsName` | Alias keys registered |
|---|---|---|
| `using Code;` | `vox_mod_Code` | `Code` (+ flat import) |
| `using Code.math;` | `vox_mod_Code_math` | `math` |
| `using Code.window;` | `vox_mod_Code_window` | `window` |
| `using Code.window.ui;` | `vox_mod_Code_window_ui` | `ui`, `window.ui` |
| `using Code.window._init_;` | `vox_mod_Code_window` | `window` (same as above) |
| `using myMod;` | `vox_mod_myMod` | `myMod` |
| `using app.util;` | `vox_mod_app_util` | `util`, `app.util` |

Rule (`Parser.h:1645-1658`): always `lastSegment`; additionally the module path **with the leading
`Code.` removed** if that differs from the last segment. Consequently the literal prefix `Code.`
is *not* an alias prefix.

### 2.3 Qualified access — verified matrix

Run against the real `vox.exe` (scratch files, `using Code;` present in all of them):

| Expression | Result | Evidence |
|---|---|---|
| `using Code.math;` … `math.PI` | ✅ `3.141593` | compiled and ran |
| `using Code.math;` … `Code.math.PI` | ❌ `NameException: 'math' is not defined in namespace 'Code'` | same with and without `using Code.math;` |
| `using Code.math;` … `PI` | ❌ `NameException: 'PI' is not defined` | namespace import is not flat |
| `using Code.math.*;` … `PI` | ✅ `3.141593` | flat import |
| `using Code.window;` … `screen.Screen s;` | ✅ compiles | transitive alias from `window/_init_.v` |
| (no `using Code.window;`) … `screen.Screen` | ❌ `'screen' is not a known namespace, class, or alias` | error message suggests `using Code.screen;` |
| `using helper;` … `helper.add(2,3)` | ✅ `5` | user module relative to source dir |

The error text for the `Code.` form is a strong hint that `Code` is a *namespace with members*
(`File`, `Debug`, builtin externs) and not a package root.

### 2.4 Class members

* Default access inside a class body is **`public`** (`Parser.h:2570`:
  `std::string currentAccess = "public";`). An unmarked `void start() { … }` is public.
* `private` / `protected` are parsed and remembered (`_classPublicMembers`), but the semantic check
  (`Parser.h:8705`) only rejects **fields** on another instance — calling a private method is not
  diagnosed. Practically: fields need the modifier, methods do not.
* Members reachable on an instance: fields, methods, signals, plus the synthesised
  `vox_type_name`, `vox_is_type` and (for structs) `toString` (`Parser.h:1731-1733`).
* Constructors appear under the name `_init_`, destructors as `_del_` (`Parser.h:1725-1726`).
* Inheritance is `class X(Base)`; the parser records bases and checks `override` / abstract /
  interface compliance. Lib uses inheritance once: all `edit` validators derive from `IDE`.

### 2.5 Collisions to be aware of

| Name | Defined in | Effect |
|---|---|---|
| `Timer` | `time.v` and `timer.v` | two different classes, two namespaces |
| `Random` | `math.v` and `random.v` | idem |
| `Path` | `path/_init_.v` and `pathlib/_init_.v` | idem, and `pathlib` is a byte-copy of `path` |
| `Color` | `window/_init_.v` (struct) | also a `window.ui` theme colour concept |

`_classToNamespace` keeps the **first** registration, so a bare `Timer` after importing both
resolves to whichever was parsed first. The LSP should always prefer the alias-qualified form and
report ambiguity rather than pick silently.

---

## 3. Inventory

Everything below is generated from the 32 `.v` files, in source order, with signatures copied
verbatim (only `{ … }` bodies and trailing `;` removed).

Legend for the **Kind** column:

| Kind | Meaning |
|---|---|
| `class` / `struct` / `interface` / `enum` | type declaration; bases shown as `class X(Base)` |
| `fn` | module-level function (`Pure Vox` unless the module also lists C++ backing) |
| `const/var` | module-level `const` or variable |
| `extern block` | start of an `extern { … }` block (C++ implemented, declared in Vox) |
| `extern` | one C++-implemented function declaration |
| `public` / `private` / `protected` `method` / `field` | class member with an explicit modifier |
| `method` / `field` | class member relying on the default `public` access |
| `ctor` | declared `self _init_(…)` with no modifier |

Parameter syntax reminders: `*T x` variadic, `&`/`ref` by-reference, `const T` by-const-ref,
bare `/` = following params are positional-only, bare `*` = following params are keyword-only,
`T?` nullable, `T x -> edit.Range[…] & edit.Literal[…]` a validated parameter,
`= expr` a default. `self _init_` is the constructor; `void _init_` is also accepted as a constructor.

<!-- FILE:_init_.v -->
#### `_init_.v`

> **Module** `Code` &middot; **File** `Lib/Code/_init_.v` &middot; **Loaded by** `using Code;`
>
> Vox standard library – the friendly everyday toolbox that ships with every Vox program. Files, paths, console output, debug helpers and a few small utilities all live here. Vox 标准库——每个 Vox 程序都自带的小工具箱 😊

| Kind | Signature |
|---|---|
| fn | `FinalList<int> range(int startOrN, int end=0, int step=1)` |
| fn | `FinalList<int> rangeReverse(int start, int end, int step=1)` |
| extern block | `extern { ... }` |
| extern | `bool vox_file_exists(string path)` |
| extern | `bool vox_file_is_dir(string path)` |
| extern | `bool vox_file_is_file(string path)` |
| extern | `int vox_file_size(string path)` |
| extern | `void vox_file_create(string path)` |
| extern | `void vox_file_create_dir(string path)` |
| extern | `void vox_file_create_dirs(string path)` |
| extern | `void vox_file_remove(string path)` |
| extern | `void vox_file_rename(string oldPath, string newPath)` |
| extern | `void vox_file_copy_file(string src, string dst)` |
| extern | `void vox_file_copy_dir(string src, string dst)` |
| extern | `string vox_file_read_all(string path)` |
| extern | `void vox_file_write_all(string path, string text)` |
| extern | `void vox_file_append_all(string path, string text)` |
| extern | `void vox_file_write_bytes(string path, List<int> bytes)` |
| extern | `FinalList<string> vox_file_read_lines(string path)` |
| extern | `List<char> vox_file_read_chars(string path)` |
| extern | `List<int> vox_file_read_bytes(string p)` |
| extern | `void writeToConsole(string s, string end = "\n")` |
| extern | `void writeToConsoleAndGet(string text, ref string variable)` |
| extern | `void writeToConsoleError(string text, string end = "\n")` |
| extern | `void writeToConsoleWarning(string text, string end = "\n")` |
| extern | `void writeToConsoleSuc(string text, string end = "\n")` |
| extern | `void writeToConsoleTrace(string text, string end = "\n")` |
| extern | `string vox_exe_path()` |
| extern | `string vox_exe_dir()` |
| extern | `string vox_exe_name()` |
| extern | `string vox_source_path()` |
| extern | `string vox_source_dir()` |
| extern | `string vox_source_name()` |
| extern | `bool vox_is_bundled_resource(string path)` |
| extern | `string vox_read_bundled_text(string path)` |
| extern | `List<int> vox_read_bundled_bytes(string path)` |
| class | `class File` |
| private field | `private string filePath` |
| private field | `private bool _isNull` |
| public method | `public self _init_()` |
| public method | `public self _init_(string path)` |
| public method | `public string _string_()` |
| public method | `public bool isNull()` |
| public method | `public string path()` |
| public method | `public bool isExists()` |
| public method | `public string readAll()` |
| public method | `public List<int> readBytes()` |
| public method | `public bool isDir()` |
| public method | `public bool isFile()` |
| public method | `public int size()` |
| public method | `public FinalList<string> lines()` |
| public method | `public void create()` |
| public method | `public void createDir()` |
| public method | `public void createDirs()` |
| public method | `public void remove()` |
| public method | `public void rename(string newName)` |
| public method | `public void copyFile(string dest)` |
| public method | `public void copyDir(string dest)` |
| public method | `public void write(string text)` |
| public method | `public void append(string text)` |
| public method | `public void writeBytes(List<int> bytes)` |
| public method | `public List<char> chars()` |
| fn | `string exePath()` |
| fn | `string exeDir()` |
| fn | `string exeName()` |
| fn | `File exeFile()` |
| fn | `string sourcePath()` |
| fn | `string sourceDir()` |
| fn | `string sourceName()` |
| fn | `int stringToInt(string s, int def=0)` |
| class | `class Debug` |
| public method | `public static void log(*string texts, *, string sep=" ", string end="\n")` |
| public method | `public static void vin(string text, ref string variable)` |
| public method | `public static void file(string text, File path)` |
| public method | `public static void error(*string texts, *, string sep=" ", string end="\n")` |
| public method | `public static void warning(*string texts, *, string sep=" ", string end="\n")` |
| public method | `public static void suc(*string texts, *, string sep=" ", string end="\n")` |
| public method | `public static void trace(*string texts, *, string sep=" ", string end="\n")` |

*C++ backing:* `debugFor`, `fileFor` &middot; *extern decls:* 33

<!-- FILE:argparse.v -->
#### `argparse.v`

> **Module** `Code.argparse` &middot; **File** `Lib/Code/argparse.v` &middot; **Loaded by** `using Code.argparse;`
>
> Parse command-line arguments without the pain: declare flags, options and positionals, then read a friendly Namespace back. Help text, `--help`, short option bundling and subcommands come along for free 🧩

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `FinalList<string> vox_arg_list()` |
| extern | `string vox_arg_program()` |
| extern | `int vox_arg_count()` |
| extern | `string vox_env_get(string name)` |
| class | `class _ArgSpec` |
| public field | `public string dest` |
| public field | `public string longName` |
| public field | `public string shortName` |
| public field | `public string help` |
| public field | `public string kind` |
| public field | `public bool isFlag` |
| public field | `public bool isPositional` |
| public field | `public bool hasDefault` |
| public field | `public string defaultStr` |
| public field | `public bool hasChoices` |
| public field | `public FinalList<string> choices` |
| public field | `public bool isAppend` |
| public field | `public bool isVariadic` |
| public field | `public bool isOptional` |
| public field | `public bool required` |
| public field | `public string envVar` |
| public method | `public void _init_()` |
| class | `class Namespace` |
| private field | `private Dict<string, string> _vals` |
| private field | `private Dict<string, bool> _has` |
| private field | `private Dict<string, FinalList<string>> _lists` |
| private field | `private string _subcommand` |
| private field | `private List<Namespace> _subArgsList` |
| public method | `public void _init_()` |
| public method | `public void _set(string dest, string val)` |
| public method | `public void _append(string dest, string val)` |
| public method | `public bool has(string dest)` |
| public method | `public string getString(string dest)` |
| public method | `public int getInt(string dest)` |
| public method | `public int64 getInt64(string dest)` |
| public method | `public double getDouble(string dest)` |
| public method | `public bool getBool(string dest)` |
| public method | `public FinalList<string> getList(string dest)` |
| public method | `public FinalList<string> keys()` |
| public method | `public void _setSubcommand(string name)` |
| public method | `public void _setSubArgs(Namespace sub)` |
| public method | `public string getSubcommand()` |
| public method | `public bool hasSubcommand()` |
| public method | `public Namespace getSubArgs()` |
| public method | `public bool isDone()` |
| public method | `public void _markExit()` |
| class | `class ArgumentParser` |
| private field | `private string _prog` |
| private field | `private string _desc` |
| private field | `private List<_ArgSpec> _positionals` |
| private field | `private List<_ArgSpec> _options` |
| private field | `private Dict<string, int> _optMap` |
| private field | `private List<string> _subNames` |
| private field | `private Dict<string, int> _subIdx` |
| private field | `private List<ArgumentParser> _subparsers` |
| public method | `public void _init_(string prog)` |
| public method | `public void _init_(string prog, string desc)` |
| public method | `public string prog()` |
| public method | `public string description()` |
| public method | `public void addArgString(string name, string help = "")` |
| public method | `public void addArgInt(string name, string help = "")` |
| public method | `public void addArgInt64(string name, string help = "")` |
| public method | `public void addArgDouble(string name, string help = "")` |
| public method | `public void addArgStringOptional(string name, string help, string dft)` |
| public method | `public void addArgIntOptional(string name, string help, int dft)` |
| public method | `public void addArgInt64Optional(string name, string help, int64 dft)` |
| public method | `public void addArgDoubleOptional(string name, string help, double dft)` |
| private method | `private void _addPositionalOpt(string name, string kind, string help, string dft)` |
| public method | `public void addArgStringVariadic(string name, string help = "")` |
| public method | `public void addArgIntVariadic(string name, string help = "")` |
| public method | `public void addArgStringChoices(string name, string help, FinalList<string> choices)` |
| public method | `public void addArgIntChoices(string name, string help, FinalList<string> choices)` |
| public method | `public void addArgStringOptionalChoices(string name, string help, string dft, FinalList<string> choices)` |
| private method | `private void _addPositional(string name, string kind, string help)` |
| public method | `public void addOptString(string ln, string sn = "", string help = "", string dft = "")` |
| public method | `public void addOptInt(string ln, string sn = "", string help = "", int dft = 0)` |
| public method | `public void addOptInt64(string ln, string sn = "", string help = "", int64 dft = 0)` |
| public method | `public void addOptDouble(string ln, string sn = "", string help = "", double dft = 0.0)` |
| public method | `public void addFlag(string ln, string sn = "", string help = "")` |
| public method | `public void addOptStringRequired(string ln, string sn = "", string help = "")` |
| public method | `public void addOptIntRequired(string ln, string sn = "", string help = "")` |
| public method | `public void addOptInt64Required(string ln, string sn = "", string help = "")` |
| public method | `public void addOptStringEnv(string ln, string sn, string help, string dft, string envVar)` |
| public method | `public void addOptIntEnv(string ln, string sn, string help, int dft, string envVar)` |
| public method | `public void addOptInt64Env(string ln, string sn, string help, int64 dft, string envVar)` |
| public method | `public void addOptStringChoices(string ln, string sn, string help, string dft, FinalList<string> choices)` |
| public method | `public void addOptIntChoices(string ln, string sn, string help, int dft, FinalList<string> choices)` |
| public method | `public void addOptStringAppend(string ln, string sn = "", string help = "")` |
| public method | `public void addOptIntAppend(string ln, string sn = "", string help = "")` |
| public method | `public void addOptInt64Append(string ln, string sn = "", string help = "")` |
| public method | `public void addOptDoubleAppend(string ln, string sn = "", string help = "")` |
| private method | `private void _addOption(string ln, string sn, string kind, string help, bool hasDefault, string dftStr)` |
| public method | `public bool hasOption(string name)` |
| public method | `public void addSubparser(string name, ArgumentParser sub)` |
| public method | `public bool hasSubparsers()` |
| public method | `public Namespace parseArgs()` |
| public method | `public Namespace parseArgs(FinalList<string> argv)` |
| public method | `public string helpText()` |
| private method | `private bool _isOption(string tok)` |
| private method | `private bool _isShortBundle(string tok)` |
| private method | `private FinalList<string> _expandShortBundle(string tok)` |
| private method | `private bool _validate(_ArgSpec s, string val)` |
| private method | `private bool _inChoices(FinalList<string> cs, string val)` |
| private method | `private bool _isIntStr(string s)` |
| private method | `private bool _isDoubleStr(string s)` |
| private method | `private string _joinChoices(FinalList<string> cs)` |
| private method | `private string _pad(string s, int width)` |
| private method | `private string _emitRow(string names, string help, string suffix)` |
| private method | `private string _upper(string s)` |
| private method | `private Namespace _fail(string msg)` |
| private method | `private Namespace _failInvalid(_ArgSpec s, string name, string val)` |
| fn | `FinalList<string> rawArgs()` |
| fn | `string programName()` |
| fn | `int rawArgCount()` |

*C++ backing:* none &middot; *extern decls:* 4

<!-- FILE:asyncio.v -->
#### `asyncio.v`

> **Module** `Code.asyncio` &middot; **File** `Lib/Code/asyncio.v` &middot; **Loaded by** `using Code.asyncio;`
>
> Start work in the background and collect the result later: hand a function to `run()` and it gives you a Task you can poll or wait on. 在后台启动任务，稍后再取结果：把函数交给 `run()`，

| Kind | Signature |
|---|---|
| class | `template <typename T> class Task` |
| extern block | `extern { ... }` |
| extern | `template <typename T> Task<T> vox_task_run(any fn)` |
| extern | `template <typename T> T vox_task_get(Task<T> h)` |
| extern | `template <typename T> bool vox_task_ready(Task<T> h)` |
| extern | `template <typename T> void vox_task_then(Task<T> h, void(T) cb)` |
| fn | `template <typename T> Task<T> run(any fn)` |

*C++ backing:* none &middot; *extern decls:* 4

<!-- FILE:cryptolib/_init_.v -->
#### `cryptolib/_init_.v`

> **Module** `Code.cryptolib` &middot; **File** `Lib/Code/cryptolib/_init_.v` &middot; **Loaded by** `using Code.cryptolib;`
>
> `cryptolib` – a tiny XXTEA helper for encrypting and decrypting byte data, handy for protecting packaged commercial resources. `cryptolib`——基于 XXTEA 的加密/解密小工具，适合保护打包的商业资源。

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `List<byte> vox_crypt_encrypt(List<byte> data, string key)` |
| extern | `List<byte> vox_crypt_decrypt(List<byte> data, string key)` |
| class | `class Crypt` |
| public method | `public static List<byte> encrypt(List<byte> data, string key)` |
| public method | `public static List<byte> decrypt(List<byte> data, string key)` |

*C++ backing:* `cryptolibFor` &middot; *extern decls:* 2

<!-- FILE:csv.v -->
#### `csv.v`

> **Module** `Code.csv` &middot; **File** `Lib/Code/csv.v` &middot; **Loaded by** `using Code.csv;`
>
> Read and write RFC 4180 style CSV text. Rows and fields go in, rows and fields come out, and Table adds header-name lookup so you can ask for a column by name instead of by index 😊

| Kind | Signature |
|---|---|
| fn | `FinalList<FinalList<string>> parse(string text)` |
| fn | `FinalList<FinalList<string>> parseFile(File file)` |
| fn | `string escapeField(string s)` |
| fn | `string stringify(FinalList<FinalList<string>> rows)` |
| fn | `void writeFile(File file, FinalList<FinalList<string>> rows)` |
| class | `class Table` |
| public field | `public FinalList<string> headers` |
| public field | `public FinalList<FinalList<string>> rows` |
| public method | `public void _init_(FinalList<string> h, FinalList<FinalList<string>> r)` |
| public method | `public int size()` |
| public method | `public int columnCount()` |
| public method | `public string get(int i, string column)` |
| public method | `public bool hasColumn(string column)` |
| public method | `public Dict<string, string> rowAsDict(int i)` |
| fn | `Table parseTable(string text)` |
| fn | `Table parseTableFile(File file)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:dynamic.v -->
#### `dynamic.v`

> **Module** `Code.dynamic` &middot; **File** `Lib/Code/dynamic.v` &middot; **Loaded by** `using Code.dynamic;`
>
> Arbitrary-precision numbers for when int and double are just not big enough. DynamicInt stores digits in base 10000, DynamicDouble keeps a scaled DynamicInt, and the usual + - * / < operators simply work ✨

| Kind | Signature |
|---|---|
| class | `class DynamicInt` |
| public field | `public List<int> digits` |
| public field | `public bool isNegative` |
| ctor | `self _init_()` |
| ctor | `self _init_(int val)` |
| ctor | `self _init_(string s)` |
| method | `void _trim_()` |
| method | `string _string_()` |
| method | `DynamicInt _add_(DynamicInt rhs)` |
| method | `DynamicInt _sub_(DynamicInt rhs)` |
| method | `DynamicInt _mul_(DynamicInt rhs)` |
| method | `DynamicInt _div_(DynamicInt rhs)` |
| method | `DynamicInt _mod_(DynamicInt rhs)` |
| method | `bool _abs_greater_(DynamicInt rhs)` |
| method | `bool _lt_(DynamicInt rhs)` |
| class | `class DynamicDouble` |
| public field | `public DynamicInt val` |
| public field | `public int scale` |
| ctor | `self _init_()` |
| ctor | `self _init_(string s)` |
| method | `List<DynamicInt> _align_(DynamicDouble rhs)` |
| method | `string _string_()` |
| method | `DynamicDouble _add_(DynamicDouble rhs)` |
| method | `DynamicDouble _sub_(DynamicDouble rhs)` |
| method | `DynamicDouble _mul_(DynamicDouble rhs)` |
| method | `DynamicDouble _div_(DynamicDouble rhs)` |
| method | `void _trim_()` |
| method | `bool _lt_(DynamicDouble rhs)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:edit.v -->
#### `edit.v`

> **Module** `Code.edit` &middot; **File** `Lib/Code/edit.v` &middot; **Loaded by** `using Code.edit;`
>
> Small reusable validators for checking user input. Each one throws a ValueException with a friendly message when a value is out of range, null, too long, too short, or not in the allowed list ✨

| Kind | Signature |
|---|---|
| class | `class IDE` |
| class | `class Range(IDE)` |
| ctor | `self _init_(int number, int minNumber, int maxNumber)` |
| class | `class NonNull(IDE)` |
| ctor | `self _init_(string text)` |
| class | `class MaxSize(IDE)` |
| ctor | `self _init_(string text, int maxNumber)` |
| class | `class MinSize(IDE)` |
| ctor | `self _init_(string text, int minNumber)` |
| class | `class Equal(IDE)` |
| ctor | `self _init_(string text, *string goalTexts)` |
| ctor | `self _init_(int64 num, *int64 goalNums)` |
| ctor | `self _init_(double num, *double goalNums)` |
| class | `class Literal(IDE)` |
| class | `template <typename T> class LiteralArguments(IDE)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:encoding.v -->
#### `encoding.v`

> **Module** `Code.encoding` &middot; **File** `Lib/Code/encoding.v` &middot; **Loaded by** `using Code.encoding;`
>
> Turn bytes into text and back again: Base64, hexadecimal and URL encoding, all as plain string in, string out helpers 🧩 在字节和文本之间来回转换：Base64、十六进制和 URL 编码，

| Kind | Signature |
|---|---|
| const/var | `const string BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"` |
| const/var | `const string BASE64_URL_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"` |
| fn | `int _byteAt(string s, int i)` |
| fn | `int _base64Index(string chars, char c)` |
| fn | `string _base64EncodeWith(string s, string chars, bool padding)` |
| fn | `string _base64DecodeWith(string s, string chars)` |
| fn | `string base64Encode(string s)` |
| fn | `string base64Decode(string s)` |
| fn | `string base64UrlEncode(string s)` |
| fn | `string base64UrlDecode(string s)` |
| const/var | `string HEX_LOWER = "0123456789abcdef"` |
| const/var | `string HEX_UPPER = "0123456789ABCDEF"` |
| fn | `string _hexEncodeWith(string s, string chars)` |
| fn | `int _hexDigit(char c)` |
| fn | `string hexEncode(string s)` |
| fn | `string hexEncodeUpper(string s)` |
| fn | `string hexDecode(string s)` |
| fn | `bool _isUrlSafe(char c)` |
| fn | `string urlEncode(string s)` |
| fn | `string urlEncodePath(string s)` |
| fn | `string urlDecode(string s)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:hash.v -->
#### `hash.v`

> **Module** `Code.hash` &middot; **File** `Lib/Code/hash.v` &middot; **Loaded by** `using Code.hash;`
>
> Checksums and digests for strings: CRC32 for a quick integrity check and MD5 for a classic 128-bit fingerprint. Pass text in, get the digest back as text 😊 字符串校验和与摘要：CRC32 用于快速完整性检查，MD5 用于经典的 128 位指纹。

| Kind | Signature |
|---|---|
| fn | `int _hashByteAt(string s, int i)` |
| fn | `uint32 _rotl32(uint32 x, int n)` |
| fn | `string _u32HexLE(uint32 v)` |
| const/var | `FinalList<uint32> _crc32Table = {}` |
| fn | `void _ensureCrc32Table()` |
| fn | `uint32 crc32(string s)` |
| fn | `string crc32Hex(string s)` |
| fn | `string md5(string s)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:ini.v -->
#### `ini.v`

> **Module** `Code.ini` &middot; **File** `Lib/Code/ini.v` &middot; **Loaded by** `using Code.ini;`
>
> Read and write classic .ini config files: bracketed sections, `key = value` lines, and the usual `#` / `;` comments. Missing keys fall back to a default you pick, so lookups stay friendly 😊

| Kind | Signature |
|---|---|
| fn | `string _iniTrim(string s)` |
| fn | `bool _iniIsComment(string s)` |
| fn | `string _iniStripInlineComment(string s)` |
| fn | `string _iniStripQuotes(string s)` |
| class | `class IniFile` |
| public field | `public Dict<string, Dict<string, string>> sections` |
| public method | `public void _init_()` |
| public method | `public string get(string section, string key)` |
| public method | `public string getOr(string section, string key, string dft)` |
| public method | `public bool has(string section, string key)` |
| public method | `public bool hasSection(string section)` |
| public method | `public void set(string section, string key, string value)` |
| public method | `public void removeKey(string section, string key)` |
| public method | `public void removeSection(string section)` |
| public method | `public FinalList<string> sectionNames()` |
| public method | `public FinalList<string> keyNames(string section)` |
| public method | `public Dict<string, string> sectionDict(string section)` |
| public method | `public string stringify()` |
| public method | `public string _string_()` |
| fn | `IniFile parse(string text)` |
| fn | `IniFile parseFile(File file)` |
| fn | `void writeFile(File file, IniFile f)` |
| fn | `string stringify(IniFile f)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:json.v -->
#### `json.v`

> **Module** `Code.json` &middot; **File** `Lib/Code/json.v` &middot; **Loaded by** `using Code.json;`
>
> Parse JSON text into a JsonValue tree and write it back out. Values know their own type, lookups stay calm when a key is missing, and you can print pretty or compact as you like ✨

| Kind | Signature |
|---|---|
| class | `class JsonValue` |
| public field | `public int kind` |
| public field | `public bool b` |
| public field | `public int64 i` |
| public field | `public double d` |
| public field | `public string s` |
| public field | `public List<JsonValue> arr` |
| public field | `public Dict<string, JsonValue> obj` |
| public method | `public void _init_()` |
| public method | `public string _string_()` |
| public method | `public static JsonValue makeNull()` |
| public method | `public static JsonValue makeBool(bool x)` |
| public method | `public static JsonValue makeInt(int64 x)` |
| public method | `public static JsonValue makeDouble(double x)` |
| public method | `public static JsonValue makeString(string x)` |
| public method | `public static JsonValue makeArray(List<JsonValue> a)` |
| public method | `public static JsonValue makeObject(Dict<string, JsonValue> o)` |
| public method | `public bool isNull()` |
| public method | `public bool isBool()` |
| public method | `public bool isInt()` |
| public method | `public bool isDouble()` |
| public method | `public bool isString()` |
| public method | `public bool isArray()` |
| public method | `public bool isObject()` |
| public method | `public bool asBool()` |
| public method | `public int64 asInt()` |
| public method | `public double asDouble()` |
| public method | `public string asString()` |
| public method | `public JsonValue get(string key)` |
| public method | `public JsonValue at(int idx)` |
| public method | `public int size()` |
| public method | `public bool has(string key)` |
| public method | `public string stringify()` |
| public method | `public string stringify(int indent)` |
| public method | `public string stringifyCompact()` |
| private method | `private string _pad(int depth, int indent)` |
| private method | `private string _escapeString(string x)` |
| private method | `private string _serialize(int indent, bool pretty)` |
| class | `class JsonParser` |
| private field | `private string text` |
| private field | `private int pos` |
| private field | `private int len` |
| public method | `public void _init_(string t)` |
| private method | `private void skipWs()` |
| private method | `private char peek()` |
| private method | `private char next()` |
| private method | `private bool match(char c)` |
| private method | `private void expect(char c, string what)` |
| public method | `public JsonValue parse()` |
| private method | `private JsonValue parseValue()` |
| private method | `private JsonValue parseObject()` |
| private method | `private JsonValue parseArray()` |
| private method | `private string parseString()` |
| private method | `private string _cpToUtf8(int cp)` |
| private method | `private JsonValue parseBool()` |
| private method | `private JsonValue parseNull()` |
| private method | `private JsonValue parseNumber()` |
| fn | `JsonValue parse(string text)` |
| fn | `JsonValue parseFile(File file)` |
| fn | `void writeFile(File file, JsonValue v)` |
| fn | `void writeFileCompact(File file, JsonValue v)` |
| fn | `string stringify(JsonValue v)` |
| fn | `string stringifyCompact(JsonValue v)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:log.v -->
#### `log.v`

> **Module** `Code.log` &middot; **File** `Lib/Code/log.v` &middot; **Loaded by** `using Code.log;`
>
> Structured logging with levels, timestamps, colored console output, file output, log rotation and pass / fail counters. Everything is a plain function, so you can call it from anywhere. 😊

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `string vox_now_string()` |
| extern | `void vox_log_open(string path, bool append)` |
| extern | `void vox_log_write(string line)` |
| extern | `void vox_log_flush()` |
| extern | `void vox_log_close()` |
| const/var | `const int TRACE = 0` |
| const/var | `const int DEBUG = 1` |
| const/var | `const int INFO = 2` |
| const/var | `const int WARN = 3` |
| const/var | `const int ERROR = 4` |
| const/var | `const int OFF = 5` |
| const/var | `const int TEXT = 0` |
| const/var | `const int JSON = 1` |
| const/var | `int _level = 2` |
| const/var | `string _file = ""` |
| const/var | `bool _useTimestamp = true` |
| const/var | `bool _useLevelName = true` |
| const/var | `int _format = 0` |
| const/var | `int64 _maxFileSize = 0` |
| const/var | `int _passCount = 0` |
| const/var | `int _failCount = 0` |
| fn | `void setLevel(int lvl)` |
| fn | `int getLevel()` |
| fn | `void setTimestamp(bool on)` |
| fn | `void setLevelName(bool on)` |
| fn | `void setFormat(int fmt)` |
| fn | `void setMaxFileSize(int64 bytes)` |
| fn | `void setMaxFileSizeMB(double mb)` |
| fn | `int count()` |
| fn | `int fail()` |
| fn | `int total()` |
| fn | `void resetCount()` |
| fn | `void reset()` |
| fn | `string _join(List<string> parts)` |
| fn | `string _jsonEsc(string s)` |
| fn | `string _safeStamp(string t)` |
| fn | `void _rotateIfNeeded(string path)` |
| fn | `string _formatLine(string lvlName, string msg)` |
| fn | `void _emit(int lvl, string lvlName, string msg)` |
| fn | `void _write(int lvl, string lvlName, string msg)` |
| fn | `void trace(*string parts)` |
| fn | `void debug(*string parts)` |
| fn | `void info (*string parts)` |
| fn | `void warn (*string parts)` |
| fn | `void error(*string parts)` |
| fn | `void section(*string parts)` |
| fn | `void assert(bool cond, *string parts)` |
| fn | `void assertFatal(bool cond, *string parts)` |
| fn | `void toFile(File file, string mode -> edit.Literal["append", "write"] & edit.Equal["append", "write"])` |
| fn | `void toConsole()` |
| fn | `void flush()` |

*C++ backing:* `debugFor` &middot; *extern decls:* 5

<!-- FILE:lua/_init_.v -->
#### `lua/_init_.v`

> **Module** `Code.lua` &middot; **File** `Lib/Code/lua/_init_.v` &middot; **Loaded by** `using Code.lua;`
>
> Embed Lua 5.4 in a Vox program. Create a `LuaState`, run Lua code, exchange globals and call Lua functions. Think of it as a small lupa-style bridge for Vox. 在 Vox 里嵌入 Lua 5.4：创建 `LuaState`、执行 Lua 代码、交换全局变量、调用 Lua 函数。可以把它理解成 Vox 版的 lupa 小桥接。

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `int64 vox_lua_new()` |
| extern | `void vox_lua_close(int64 handle)` |
| extern | `void vox_lua_openlibs(int64 handle)` |
| extern | `string vox_lua_version()` |
| extern | `void vox_lua_exec(int64 handle, string code, string chunk)` |
| extern | `string vox_lua_eval_string(int64 handle, string code, string chunk)` |
| extern | `int64 vox_lua_eval_int(int64 handle, string code, string chunk)` |
| extern | `double vox_lua_eval_double(int64 handle, string code, string chunk)` |
| extern | `bool vox_lua_eval_bool(int64 handle, string code, string chunk)` |
| extern | `void vox_lua_set_global_int(int64 handle, string name, int64 value)` |
| extern | `void vox_lua_set_global_double(int64 handle, string name, double value)` |
| extern | `void vox_lua_set_global_bool(int64 handle, string name, bool value)` |
| extern | `void vox_lua_set_global_string(int64 handle, string name, string value)` |
| extern | `void vox_lua_set_global_nil(int64 handle, string name)` |
| extern | `bool vox_lua_has_global(int64 handle, string name)` |
| extern | `int64 vox_lua_get_global_int(int64 handle, string name)` |
| extern | `double vox_lua_get_global_double(int64 handle, string name)` |
| extern | `bool vox_lua_get_global_bool(int64 handle, string name)` |
| extern | `string vox_lua_get_global_string(int64 handle, string name)` |
| extern | `string vox_lua_get_table_string(int64 handle, string table, string key)` |
| extern | `int64 vox_lua_get_table_int(int64 handle, string table, string key)` |
| extern | `double vox_lua_get_table_double(int64 handle, string table, string key)` |
| extern | `bool vox_lua_get_table_bool(int64 handle, string table, string key)` |
| extern | `void vox_lua_set_table_string(int64 handle, string table, string key, string value)` |
| extern | `void vox_lua_set_table_int(int64 handle, string table, string key, int64 value)` |
| extern | `void vox_lua_set_table_double(int64 handle, string table, string key, double value)` |
| extern | `void vox_lua_set_table_bool(int64 handle, string table, string key, bool value)` |
| extern | `string vox_lua_call_string(int64 handle, string fn, List<string> args)` |
| extern | `int64 vox_lua_call_int(int64 handle, string fn, List<string> args)` |
| extern | `double vox_lua_call_double(int64 handle, string fn, List<string> args)` |
| extern | `bool vox_lua_call_bool(int64 handle, string fn, List<string> args)` |
| extern | `void vox_lua_set_global_function(int64 handle, string name, any fn)` |
| extern | `void vox_lua_set_table_function(int64 handle, string table, string key, any fn)` |
| extern | `int64 vox_lua_userdata_new(int64 handle, string typeName)` |
| extern | `void vox_lua_set_global_userdata(int64 handle, int64 id, string name)` |
| extern | `void vox_lua_userdata_set_string(int64 handle, int64 id, string key, string value)` |
| extern | `void vox_lua_userdata_set_int(int64 handle, int64 id, string key, int64 value)` |
| extern | `void vox_lua_userdata_set_double(int64 handle, int64 id, string key, double value)` |
| extern | `void vox_lua_userdata_set_bool(int64 handle, int64 id, string key, bool value)` |
| extern | `void vox_lua_userdata_set_function(int64 handle, int64 id, string key, any fn)` |
| extern | `string vox_lua_userdata_get_string(int64 handle, int64 id, string key)` |
| extern | `int64 vox_lua_userdata_get_int(int64 handle, int64 id, string key)` |
| extern | `double vox_lua_userdata_get_double(int64 handle, int64 id, string key)` |
| extern | `bool vox_lua_userdata_get_bool(int64 handle, int64 id, string key)` |
| fn | `string luaVersion()` |
| class | `class LuaUserdata` |
| private field | `private int64 stateHandle = 0` |
| private field | `private int64 id = 0` |
| public method | `public self _init_(int64 stateHandle, int64 id)` |
| public method | `public void setString(string key, string value)` |
| public method | `public void setInt(string key, int value)` |
| public method | `public void setInt(string key, int64 value)` |
| public method | `public void setDouble(string key, double value)` |
| public method | `public void setBool(string key, bool value)` |
| public method | `public void setFunction(string key, any fn)` |
| public method | `public string getString(string key)` |
| public method | `public int64 getInt(string key)` |
| public method | `public double getDouble(string key)` |
| public method | `public bool getBool(string key)` |
| public method | `public void setGlobal(string name)` |
| class | `class LuaState` |
| private field | `private int64 handle = 0` |
| public method | `public self _init_()` |
| public method | `public void _del_()` |
| public method | `public int64 getHandle()` |
| public method | `public string version()` |
| public method | `public LuaUserdata newUserdata(string typeName)` |
| public method | `public void openLibs()` |
| public method | `public void exec(string code, string chunkName="<vox>")` |
| public method | `public string evalString(string code, string chunkName="<vox>")` |
| public method | `public int64 evalInt(string code, string chunkName="<vox>")` |
| public method | `public double evalDouble(string code, string chunkName="<vox>")` |
| public method | `public bool evalBool(string code, string chunkName="<vox>")` |
| public method | `public string eval(string code, string chunkName="<vox>")` |
| public method | `public void setGlobal(string name, string value)` |
| public method | `public void setGlobalString(string name, string value)` |
| public method | `public void setGlobalInt(string name, int value)` |
| public method | `public void setGlobalInt(string name, int64 value)` |
| public method | `public void setGlobalDouble(string name, double value)` |
| public method | `public void setGlobalBool(string name, bool value)` |
| public method | `public void setGlobalNil(string name)` |
| public method | `public bool hasGlobal(string name)` |
| public method | `public int64 getGlobalInt(string name)` |
| public method | `public double getGlobalDouble(string name)` |
| public method | `public bool getGlobalBool(string name)` |
| public method | `public string getGlobalString(string name)` |
| public method | `public string getTableString(string table, string key)` |
| public method | `public int64 getTableInt(string table, string key)` |
| public method | `public double getTableDouble(string table, string key)` |
| public method | `public bool getTableBool(string table, string key)` |
| public method | `public void setTableString(string table, string key, string value)` |
| public method | `public void setTableInt(string table, string key, int64 value)` |
| public method | `public void setTableDouble(string table, string key, double value)` |
| public method | `public void setTableBool(string table, string key, bool value)` |
| public method | `public string callString(string fn, List<string> args)` |
| public method | `public int64 callInt(string fn, List<string> args)` |
| public method | `public double callDouble(string fn, List<string> args)` |
| public method | `public bool callBool(string fn, List<string> args)` |
| public method | `public void setGlobalFunction(string name, any fn)` |
| public method | `public void setTableFunction(string table, string key, any fn)` |

*C++ backing:* `luaFor` &middot; *extern decls:* 44

<!-- FILE:math.v -->
#### `math.v`

> **Module** `Code.math` &middot; **File** `Lib/Code/math.v` &middot; **Loaded by** `using Code.math;`
>
> A small, dependency-free math kit: constants, trigonometry, powers, vectors, matrices and a few statistics helpers. Everything is pure Vox, so it runs wherever Vox runs. 😊

| Kind | Signature |
|---|---|
| const/var | `const double PI = 3.14159265358979323846` |
| const/var | `const double E = 2.71828182845904523536` |
| fn | `double sqrt(double x)` |
| fn | `double normalizeAngle(double x)` |
| fn | `double sin(double x)` |
| fn | `double cos(double x)` |
| fn | `double tan(double x)` |
| fn | `double powInt(double x, int n)` |
| fn | `double exp(double x)` |
| fn | `double ln(double x)` |
| fn | `double pow(double x, double y)` |
| fn | `double abs(double x)` |
| fn | `int abs(int x)` |
| fn | `double floor(double x)` |
| fn | `double ceil(double x)` |
| fn | `double round(double x)` |
| fn | `double min(double a, double b)` |
| fn | `double max(double a, double b)` |
| fn | `int min(int a, int b)` |
| fn | `int max(int a, int b)` |
| fn | `double clamp(double x, double lo, double hi)` |
| fn | `int sign(double x)` |
| class | `class Vector2` |
| private field | `private double x` |
| private field | `private double y` |
| public method | `public self _init_(double x, double y)` |
| public method | `public self _init_()` |
| public method | `public Vector2 clone()` |
| public method | `public Vector2 _add_(Vector2 o)` |
| public method | `public Vector2 _sub_(Vector2 o)` |
| public method | `public Vector2 _mul_(Vector2 s)` |
| public method | `public Vector2 _div_(Vector2 s)` |
| public method | `public Vector2 _neg_()` |
| public method | `public double _dot_(Vector2 o)` |
| public method | `public double cross(Vector2 o)` |
| public method | `public double length()` |
| public method | `public double lengthSquared()` |
| public method | `public Vector2 normalized()` |
| public method | `public double distance(Vector2 o)` |
| public method | `public Vector2 lerp(Vector2 o, double t)` |
| public method | `public Vector2 rotated(double radians)` |
| public method | `public bool _eq_(Vector2 o)` |
| public method | `public string toString()` |
| const/var | `const double TAU = 6.28318530717958647692` |
| const/var | `const double HALF_PI = 1.57079632679489661923` |
| const/var | `const double QUARTER_PI = 0.78539816339744830962` |
| const/var | `const double INV_PI = 0.31830988618379067154` |
| const/var | `const double INV_2PI = 0.15915494309189533577` |
| const/var | `const double SQRT2 = 1.41421356237309504880` |
| const/var | `const double INV_SQRT2 = 0.70710678118654752440` |
| const/var | `const double LN2 = 0.69314718055994530942` |
| const/var | `const double LN10 = 2.30258509299404568402` |
| const/var | `const double EPSILON = 1e-10` |
| fn | `double atan(double x)` |
| fn | `double atan2(double y, double x)` |
| fn | `double asin(double x)` |
| fn | `double acos(double x)` |
| fn | `double sinh(double x)` |
| fn | `double cosh(double x)` |
| fn | `double tanh(double x)` |
| fn | `double log10(double x)` |
| fn | `double log2(double x)` |
| fn | `double log(double base, double x)` |
| fn | `double degToRad(double deg)` |
| fn | `double radToDeg(double rad)` |
| fn | `double sqr(double x)` |
| fn | `double fract(double x)` |
| fn | `double mod(double x, double y)` |
| fn | `double lerp(double a, double b, double t)` |
| fn | `double clamp01(double x)` |
| fn | `double smoothstep(double e0, double e1, double x)` |
| fn | `double smootherstep(double e0, double e1, double x)` |
| fn | `bool isApprox(double a, double b, double eps)` |
| fn | `int gcd(int a, int b)` |
| fn | `int lcm(int a, int b)` |
| fn | `bool isPrime(int n)` |
| fn | `double factorial(int n)` |
| fn | `int64 fibonacci(int n)` |
| fn | `double sum(List<double> values)` |
| fn | `double mean(List<double> values)` |
| fn | `double variance(List<double> values)` |
| fn | `double stddev(List<double> values)` |
| fn | `List<double> sorted(List<double> values)` |
| fn | `double median(List<double> values)` |
| class | `class Random` |
| private field | `private int64 _state` |
| public method | `public self _init_(int64 seed)` |
| public method | `public self _init_()` |
| public method | `public int64 next()` |
| public method | `public double nextDouble()` |
| public method | `public int range(int lo, int hi)` |
| public method | `public double rangeDouble(double lo, double hi)` |
| fn | `List<double> solveQuadratic(double a, double b, double c)` |
| class | `class Vector3` |
| private field | `private double x` |
| private field | `private double y` |
| private field | `private double z` |
| public method | `public self _init_(double x, double y, double z)` |
| public method | `public self _init_()` |
| public method | `public Vector3 clone()` |
| public method | `public Vector3 _add_(Vector3 o)` |
| public method | `public Vector3 _sub_(Vector3 o)` |
| public method | `public Vector3 _mul_(Vector3 s)` |
| public method | `public Vector3 _div_(Vector3 s)` |
| public method | `public Vector3 _neg_()` |
| public method | `public double _dot_(Vector3 o)` |
| public method | `public Vector3 cross(Vector3 o)` |
| public method | `public double length()` |
| public method | `public double lengthSquared()` |
| public method | `public Vector3 normalized()` |
| public method | `public double distance(Vector3 o)` |
| public method | `public Vector3 lerp(Vector3 o, double t)` |
| public method | `public bool _eq_(Vector3 o)` |
| public method | `public string toString()` |
| class | `class Matrix2` |
| private field | `private double a; private double b` |
| private field | `private double c; private double d` |
| public method | `public self _init_(double a, double b, double c, double d)` |
| public method | `public self _init_()` |
| public method | `public Matrix2 _add_(Matrix2 m)` |
| public method | `public Matrix2 _mul_(Matrix2 m)` |
| public method | `public double det()` |
| public method | `public Matrix2 transpose()` |
| public method | `public Matrix2 inverse()` |
| public method | `public Vector2 transformXY(double x, double y)` |
| public method | `public string toString()` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:path/_init_.v -->
#### `path/_init_.v`

> **Module** `Code.path` &middot; **File** `Lib/Code/path/_init_.v` &middot; **Loaded by** `using Code.path;`
>
> `path` – small helpers for working with file paths: normalise, join, split and inspect them without worrying about `/` versus `\`. `path`——处理文件路径的小帮手：规范化、拼接、拆分和查看，不用再操心 `/` 和 `\` 的差别 😊

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `string vox_path_separator()` |
| const/var | `const char PATH_SLASH = '/'` |
| const/var | `const char PATH_BACKSLASH = '\\'` |
| fn | `string separator()` |
| fn | `string _pathToUnix(string p)` |
| fn | `string _pathToPlatform(string p)` |
| fn | `bool _pathIsAbsolute(string p)` |
| fn | `string _pathNormalize(string p)` |
| fn | `string _pathJoin(string a, string b)` |
| fn | `int _pathLastSlash(string p)` |
| fn | `string _pathStripTrailing(string p)` |
| fn | `string _pathBasename(string p)` |
| fn | `string _pathDirname(string p)` |
| fn | `string _pathExtension(string p)` |
| fn | `string _pathStem(string p)` |
| fn | `string toUnix(string p)` |
| fn | `string toPlatform(string p)` |
| fn | `bool isAbsolute(string p)` |
| fn | `string normalize(string p)` |
| fn | `string join(string a, string b)` |
| fn | `string basename(string p)` |
| fn | `string dirname(string p)` |
| fn | `string extension(string p)` |
| fn | `string stem(string p)` |
| fn | `string joinAll(FinalList<string> parts)` |
| fn | `FinalList<string> split(string p)` |
| class | `class Path` |
| private field | `private string _p` |
| public method | `public void _init_(string s)` |
| public method | `public string raw()` |
| public method | `public string name()` |
| public method | `public string parent()` |
| public method | `public string ext()` |
| public method | `public string stem()` |
| public method | `public bool isAbsolute()` |
| public method | `public Path join(string child)` |
| public method | `public Path normalize()` |
| public method | `public Path toPlatform()` |
| public method | `public Path toUnix()` |
| public method | `public bool exists()` |
| public method | `public bool isFile()` |
| public method | `public bool isDir()` |
| public method | `public string _string_()` |

*C++ backing:* `voxPathFor` &middot; *extern decls:* 1

<!-- FILE:pathlib/_init_.v -->
#### `pathlib/_init_.v`

> **Module** `Code.pathlib` &middot; **File** `Lib/Code/pathlib/_init_.v` &middot; **Loaded by** `using Code.pathlib;`
>
> `pathlib` – friendly helpers for working with file paths: normalise, join, split and inspect them without worrying about `/` versus `\`. `pathlib`——处理文件路径的小帮手：规范化、拼接、拆分和查看，不用再操心 `/` 和 `\` 的差别 😊

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `string vox_path_separator()` |
| const/var | `const char PATH_SLASH = '/'` |
| const/var | `const char PATH_BACKSLASH = '\\'` |
| fn | `string separator()` |
| fn | `string _pathToUnix(string p)` |
| fn | `string _pathToPlatform(string p)` |
| fn | `bool _pathIsAbsolute(string p)` |
| fn | `string _pathNormalize(string p)` |
| fn | `string _pathJoin(string a, string b)` |
| fn | `int _pathLastSlash(string p)` |
| fn | `string _pathStripTrailing(string p)` |
| fn | `string _pathBasename(string p)` |
| fn | `string _pathDirname(string p)` |
| fn | `string _pathExtension(string p)` |
| fn | `string _pathStem(string p)` |
| fn | `string toUnix(string p)` |
| fn | `string toPlatform(string p)` |
| fn | `bool isAbsolute(string p)` |
| fn | `string normalize(string p)` |
| fn | `string join(string a, string b)` |
| fn | `string basename(string p)` |
| fn | `string dirname(string p)` |
| fn | `string extension(string p)` |
| fn | `string stem(string p)` |
| fn | `string joinAll(FinalList<string> parts)` |
| fn | `FinalList<string> split(string p)` |
| class | `class Path` |
| private field | `private string _p` |
| public method | `public void _init_(string s)` |
| public method | `public string raw()` |
| public method | `public string name()` |
| public method | `public string parent()` |
| public method | `public string ext()` |
| public method | `public string stem()` |
| public method | `public bool isAbsolute()` |
| public method | `public Path join(string child)` |
| public method | `public Path normalize()` |
| public method | `public Path toPlatform()` |
| public method | `public Path toUnix()` |
| public method | `public bool exists()` |
| public method | `public bool isFile()` |
| public method | `public bool isDir()` |
| public method | `public string _string_()` |

*C++ backing:* `voxPathFor` &middot; *extern decls:* 1

<!-- FILE:random.v -->
#### `random.v`

> **Module** `Code.random` &middot; **File** `Lib/Code/random.v` &middot; **Loaded by** `using Code.random;`
>
> A tiny xorshift32 random number generator. Seed it once, then ask for numbers; the same seed always gives the same sequence, which is handy for tests and games. 😊 小巧的 xorshift32 随机数生成器。设置一次种子，之后不断取数；

| Kind | Signature |
|---|---|
| class | `class Random` |
| private field | `private uint32 state` |
| public method | `public self _init_(uint32 seed)` |
| public method | `public static Random now()` |
| private method | `private uint32 nextU32()` |
| public method | `public int next(int n)` |
| public method | `public int range(int min, int max)` |
| public method | `public bool nextBool()` |
| public method | `public double nextDouble()` |
| public method | `public double rangeDouble(double lo, double hi)` |
| public method | `public double nextDoubleClosed()` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:re.v -->
#### `re.v`

> **Module** `Code.re` &middot; **File** `Lib/Code/re.v` &middot; **Loaded by** `using Code.re;`
>
> A small regex engine written in pure Vox: matching, capturing groups, lookahead and replacement. The syntax follows the usual rules — character classes, quantifiers, anchors, groups — with the few limits listed below. ✨

| Kind | Signature |
|---|---|
| const/var | `const int RTOK_CHAR = 1` |
| const/var | `const int RTOK_ANY = 2` |
| const/var | `const int RTOK_CLASS = 3` |
| const/var | `const int RTOK_ANCHOR_S = 4` |
| const/var | `const int RTOK_ANCHOR_E = 5` |
| const/var | `const int RTOK_GROUP = 6` |
| const/var | `const int RTOK_WORDB = 7` |
| const/var | `const int RTOK_ALT = 8` |
| const/var | `const int RTOK_SEQ = 9` |
| const/var | `const int RTOK_LOOKAHEAD_POS = 10` |
| const/var | `const int RTOK_LOOKAHEAD_NEG = 11` |
| const/var | `const int RTOK_BACKREF = 12` |
| class | `class RToken` |
| public field | `public int type` |
| public field | `public char ch` |
| public field | `public string chars` |
| public field | `public bool negate` |
| public field | `public int minRep` |
| public field | `public int maxRep` |
| public field | `public int groupIdx` |
| public field | `public List<RToken> children` |
| public field | `public bool lazy` |
| public method | `public void _init_()` |
| class | `class Match` |
| public field | `public int start` |
| public field | `public int end` |
| public field | `public FinalList<string> groups` |
| public field | `public Dict<string, string> named` |
| public method | `public void _init_()` |
| class | `class Regex` |
| public field | `public string pattern` |
| public field | `public List<RToken> tokens` |
| public field | `public int groupCount` |
| private field | `private List<int> _gStart` |
| private field | `private List<int> _gEnd` |
| private field | `private Dict<string, int> _namedGroups` |
| private field | `private List<string> _groupNames` |
| public method | `public void _init_(string pattern)` |
| private method | `private void compile()` |
| private method | `private List<RToken> _compileList(int startIdx, ref int endIdx, ref int groupCounter)` |
| private method | `private List<RToken> _buildAltIfNeeded(List<List<RToken>> branches)` |
| private method | `private string _expandEscape(char esc)` |
| private method | `private string _classOf(char esc)` |
| private method | `private char _escapeChar(char esc)` |
| private method | `private bool _isWordChar(char c)` |
| private method | `private int _utf8CharLen(char b)` |
| private method | `private int _hex4(string s, int off)` |
| private method | `private string _cpToUtf8(int cp)` |
| private method | `private int _utf8Decode(string s, int off)` |
| private method | `private void _resetGroups()` |
| private method | `private void _snapGroups(List<int>& outStart, List<int>& outEnd)` |
| private method | `private void _restoreGroups(List<int>& snapStart, List<int>& snapEnd)` |
| private method | `private bool _matchTokens(List<RToken> tokenList, int tokenIdx, string s, int sIdx, ref int endIdx, int minEndIdx = -1)` |
| private method | `private bool _singleMatch(RToken tok, string s, int sIdx, ref int consumed)` |
| public method | `public bool fullMatch(string s)` |
| public method | `public bool search(string s)` |
| public method | `public int find(string s)` |
| public method | `public FinalList<Match> findMatches(string s)` |
| public method | `public FinalList<string> findAll(string s)` |
| private method | `private string _expandReplacement(string replacement, string s)` |
| public method | `public string replaceAll(string s, string replacement)` |
| public method | `public string replaceFirst(string s, string replacement)` |
| fn | `bool fullMatch(string pattern, string s)` |
| fn | `bool search(string pattern, string s)` |
| fn | `int find(string pattern, string s)` |
| fn | `FinalList<string> findAll(string pattern, string s)` |
| fn | `FinalList<Match> findMatches(string pattern, string s)` |
| fn | `string replaceAll(string pattern, string s, string replacement)` |
| fn | `string replaceFirst(string pattern, string s, string replacement)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:system/_init_.v -->
#### `system/_init_.v`

> **Module** `Code.system` &middot; **File** `Lib/Code/system/_init_.v` &middot; **Loaded by** `using Code.system;`
>
> `system` – talk to the operating system: run commands, read environment variables, inspect the machine, sleep, and juggle files and paths. `system`——和操作系统打交道的小入口：跑命令、读环境变量、查看机器信息、休眠、操作文件和路径。

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `string vox_sys_run_command(string cmd)` |
| extern | `int vox_sys_run_command_exit_code(string cmd)` |
| extern | `string vox_sys_get_system_type()` |
| extern | `string vox_sys_get_env(string key)` |
| extern | `void vox_sys_set_env(string key, string value)` |
| extern | `string vox_sys_get_cwd()` |
| extern | `bool vox_sys_chdir(string path)` |
| extern | `void vox_sys_exit(int code)` |
| extern | `string vox_sys_get_sep()` |
| extern | `string vox_sys_get_pathsep()` |
| extern | `string vox_sys_get_linesep()` |
| extern | `string vox_sys_get_name()` |
| extern | `List<int> vox_sys_urandom(int size)` |
| extern | `string vox_sys_get_temp_dir()` |
| extern | `int vox_sys_get_pid()` |
| extern | `int vox_sys_open_file(string path, int flags)` |
| extern | `void vox_sys_close_file(int fd)` |
| extern | `string vox_sys_read_fd(int fd, int size)` |
| extern | `bool vox_sys_has_env(string key)` |
| extern | `void vox_sys_unset_env(string key)` |
| extern | `void vox_sys_append_env(string name, string value, string sep)` |
| extern | `void vox_sys_prepend_env(string name, string value, string sep)` |
| extern | `string vox_sys_expand_env(string text)` |
| extern | `Dict<string, string> vox_sys_get_all_env()` |
| extern | `int vox_sys_get_parent_pid()` |
| extern | `FinalList<string> vox_sys_get_args()` |
| extern | `int vox_sys_get_arg_count()` |
| extern | `string vox_sys_get_program_name()` |
| extern | `string vox_sys_get_architecture()` |
| extern | `bool vox_sys_is_64bit()` |
| extern | `int vox_sys_get_cpu_count()` |
| extern | `int vox_sys_get_page_size()` |
| extern | `int64 vox_sys_get_total_memory()` |
| extern | `int64 vox_sys_get_available_memory()` |
| extern | `int64 vox_sys_get_uptime_ms()` |
| extern | `string vox_sys_get_host_name()` |
| extern | `string vox_sys_get_user_name()` |
| extern | `string vox_sys_get_home_dir()` |
| extern | `string vox_sys_get_config_dir()` |
| extern | `int64 vox_sys_now_millis()` |
| extern | `int64 vox_sys_now_micros()` |
| extern | `int64 vox_sys_now_nanos()` |
| extern | `int64 vox_sys_monotonic_millis()` |
| extern | `int64 vox_sys_monotonic_nanos()` |
| extern | `void vox_sys_sleep_ms(int ms)` |
| extern | `void vox_sys_sleep_micros(int us)` |
| extern | `bool vox_sys_path_exists(string path)` |
| extern | `bool vox_sys_is_file(string path)` |
| extern | `bool vox_sys_is_directory(string path)` |
| extern | `bool vox_sys_create_dir(string path)` |
| extern | `bool vox_sys_create_dirs(string path)` |
| extern | `bool vox_sys_remove_file(string path)` |
| extern | `bool vox_sys_remove_dir(string path)` |
| extern | `bool vox_sys_remove_all(string path)` |
| extern | `bool vox_sys_rename_path(string from, string to)` |
| extern | `bool vox_sys_copy_file(string from, string to, bool overwrite)` |
| extern | `bool vox_sys_copy_dir(string from, string to)` |
| extern | `int64 vox_sys_file_size(string path)` |
| extern | `List<string> vox_sys_list_dir(string path)` |
| extern | `List<string> vox_sys_list_dir_recursive(string path)` |
| extern | `string vox_sys_absolute_path(string path)` |
| extern | `string vox_sys_canonical_path(string path)` |
| extern | `string vox_sys_join_path(string a, string b)` |
| extern | `string vox_sys_parent_path(string path)` |
| extern | `string vox_sys_file_name(string path)` |
| extern | `string vox_sys_file_extension(string path)` |
| extern | `string vox_sys_file_stem(string path)` |
| extern | `void vox_sys_write_stdout(string text)` |
| extern | `void vox_sys_write_stderr(string text)` |
| extern | `string vox_sys_read_stdin_line()` |
| fn | `string runCommand(string command)` |
| fn | `int runCommandExitCode(string command)` |
| fn | `string getSystemType()` |
| fn | `string getEnv(string key)` |
| fn | `void setEnv(string key, string value)` |
| fn | `string getCwd()` |
| fn | `bool chdir(string path)` |
| const/var | `const string systemSep = vox_sys_get_sep()` |
| const/var | `const string systemPathsep = vox_sys_get_pathsep()` |
| const/var | `const string systemLinesep = vox_sys_get_linesep()` |
| const/var | `const string systemName = vox_sys_get_name()` |
| fn | `int[] urandom(int size)` |
| fn | `string getTempDir()` |
| fn | `int getPid()` |
| fn | `int openFile(string path, int flags=0)` |
| fn | `void closeFile(int fd)` |
| fn | `string readFd(int fd, int size)` |
| fn | `void exit(int code)` |
| fn | `bool hasEnv(string key)` |
| fn | `void unsetEnv(string key)` |
| fn | `void appendEnv(string name, string value, string sep="")` |
| fn | `void prependEnv(string name, string value, string sep="")` |
| fn | `string expandEnv(string text)` |
| fn | `Dict<string, string> getAllEnv()` |
| fn | `int getParentPid()` |
| fn | `FinalList<string> getArgs()` |
| fn | `int getArgCount()` |
| fn | `string getProgramName()` |
| fn | `string getArchitecture()` |
| fn | `bool is64Bit()` |
| fn | `int getCpuCount()` |
| fn | `int getPageSize()` |
| fn | `int64 getTotalMemory()` |
| fn | `int64 getAvailableMemory()` |
| fn | `int64 getUsedMemory()` |
| fn | `int64 getUptimeMs()` |
| fn | `int64 getBootTimeMs()` |
| fn | `string getHostName()` |
| fn | `string getUserName()` |
| fn | `string getHomeDir()` |
| fn | `string getConfigDir()` |
| fn | `int64 nowMillis()` |
| fn | `int64 nowMicros()` |
| fn | `int64 nowNanos()` |
| fn | `int64 monotonicMillis()` |
| fn | `int64 monotonicNanos()` |
| fn | `void sleepMs(int ms)` |
| fn | `void sleepMicros(int us)` |
| fn | `bool pathExists(string path)` |
| fn | `bool isFile(string path)` |
| fn | `bool isDirectory(string path)` |
| fn | `bool createDir(string path)` |
| fn | `bool createDirs(string path)` |
| fn | `bool removeFile(string path)` |
| fn | `bool removeDir(string path)` |
| fn | `bool removeAll(string path)` |
| fn | `bool renamePath(string from, string to)` |
| fn | `bool copyFile(string from, string to, bool overwrite=true)` |
| fn | `bool copyDir(string from, string to)` |
| fn | `int64 fileSize(string path)` |
| fn | `List<string> listDir(string path)` |
| fn | `string absolutePath(string path)` |
| fn | `string canonicalPath(string path)` |
| fn | `string joinPath(string a, string b)` |
| fn | `string joinPath(string a, string b, string c)` |
| fn | `string joinPath(string a, string b, string c, string d)` |
| fn | `string parentPath(string path)` |
| fn | `string fileName(string path)` |
| fn | `string fileExtension(string path)` |
| fn | `string fileStem(string path)` |
| fn | `void writeStdout(string text)` |
| fn | `void writeStderr(string text)` |
| fn | `string readLine(string prompt="")` |
| fn | `void addEnv(string name, string value, string sep="")` |
| fn | `void removeEnv(string name)` |
| fn | `List<string> listDirRecursive(string path)` |

*C++ backing:* `voxSystemFor` &middot; *extern decls:* 70

<!-- FILE:thread.v -->
#### `thread.v`

> **Module** `Code.thread` &middot; **File** `Lib/Code/thread.v` &middot; **Loaded by** `using Code.thread;`
>
> Lightweight threads, atomic counters and mutexes on top of the C++ thread library. Spawn a task, join them all, sleep, and share counters safely. ✨ What you get:

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `void vox_thread_spawn(void() fn)` |
| extern | `void vox_thread_sleep_ms(int64 ms)` |
| extern | `void vox_thread_sleep_sec(double sec)` |
| extern | `void vox_thread_join_all()` |
| extern | `int vox_thread_hardware()` |
| extern | `int64 vox_atomic_create(int64 init)` |
| extern | `int64 vox_atomic_get(int64 h)` |
| extern | `void vox_atomic_set(int64 h, int64 v)` |
| extern | `int64 vox_atomic_inc(int64 h)` |
| extern | `int64 vox_atomic_dec(int64 h)` |
| extern | `int64 vox_mutex_create()` |
| extern | `void vox_mutex_lock(int64 h)` |
| extern | `void vox_mutex_unlock(int64 h)` |
| class | `class AtomicInt` |
| private field | `private int64 _h` |
| public method | `public void _init_()` |
| public method | `public void _init_(int64 v)` |
| public method | `public int64 get()` |
| public method | `public void set(int64 v)` |
| public method | `public int64 inc()` |
| public method | `public int64 dec()` |
| class | `class Mutex` |
| private field | `private int64 _h` |
| public method | `public void _init_()` |
| public method | `public void lock()` |
| public method | `public void unlock()` |
| fn | `void spawn(void() fn)` |
| fn | `void sleepMs(int64 ms)` |
| fn | `void sleepSec(double s)` |
| fn | `void joinAll()` |
| fn | `int cores()` |

*C++ backing:* none &middot; *extern decls:* 13

<!-- FILE:time.v -->
#### `time.v`

> **Module** `Code.time` &middot; **File** `Lib/Code/time.v` &middot; **Loaded by** `using Code.time;`
>
> Wall-clock time helpers: current time, date fields, formatting and sleeping. ⏰ Timestamps are plain integers — milliseconds by default, with a seconds version too. 挂钟时间小工具：取当前时间、拆出年月日时分秒、格式化、睡觉。

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `int64 vox_time_now()` |
| extern | `int64 vox_time_now_sec()` |
| extern | `int vox_time_year(int64 ts)` |
| extern | `int vox_time_month(int64 ts)` |
| extern | `int vox_time_day(int64 ts)` |
| extern | `int vox_time_hour(int64 ts)` |
| extern | `int vox_time_minute(int64 ts)` |
| extern | `int vox_time_second(int64 ts)` |
| extern | `string vox_time_format(int64 ts, string pattern)` |
| extern | `void vox_time_sleep(int ms)` |
| fn | `int64 now()` |
| fn | `int64 nowSec()` |
| fn | `int year(int64 ts)` |
| fn | `int month(int64 ts)` |
| fn | `int day(int64 ts)` |
| fn | `int hour(int64 ts)` |
| fn | `int minute(int64 ts)` |
| fn | `int second(int64 ts)` |
| fn | `string format(int64 ts, string pattern)` |
| fn | `void sleep(int ms)` |
| class | `class Timer` |
| private field | `private int64 initTime = 0` |
| ctor | `self _init_()` |
| method | `void start()` |
| method | `int64 get()` |
| method | `void reset()` |

*C++ backing:* `voxTimeFor` &middot; *extern decls:* 10

<!-- FILE:timer.v -->
#### `timer.v`

> **Module** `Code.timer` &middot; **File** `Lib/Code/timer.v` &middot; **Loaded by** `using Code.timer;`
>
> A small start / stop stopwatch, measured in floating-point milliseconds. ⏰ 带 start / stop 的小秒表，用浮点毫秒计时。

| Kind | Signature |
|---|---|
| class | `class Timer` |
| private field | `private double timer` |
| private field | `private double startTime` |
| private field | `private double endTime = 0.0` |
| private field | `private bool isStart = false` |
| private field | `private bool isEnd = false` |
| public method | `public self _init_()` |
| public method | `public void start()` |
| public method | `public double get()` |
| public method | `public void stop()` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:toml.v -->
#### `toml.v`

> **Module** `Code.toml` &middot; **File** `Lib/Code/toml.v` &middot; **Loaded by** `using Code.toml;`
>
> A small TOML reader: tables, arrays of tables, inline tables, strings, numbers, booleans and datetimes. Parse some text or a file, then walk the TomlValue tree with get / at / asInt. 😊

| Kind | Signature |
|---|---|
| class | `class TomlValue` |
| public field | `public int kind` |
| public field | `public bool b` |
| public field | `public int64 i` |
| public field | `public double d` |
| public field | `public string s` |
| public field | `public List<TomlValue> arr` |
| public field | `public Dict<string, TomlValue> tbl` |
| public method | `public void _init_()` |
| public method | `public bool isNull()` |
| public method | `public bool isBool()` |
| public method | `public bool isInt()` |
| public method | `public bool isDouble()` |
| public method | `public bool isString()` |
| public method | `public bool isArray()` |
| public method | `public bool isTable()` |
| public method | `public bool isDateTime()` |
| public method | `public bool asBool()` |
| public method | `public int64 asInt()` |
| public method | `public double asDouble()` |
| public method | `public string asString()` |
| public method | `public TomlValue get(string key)` |
| public method | `public bool has(string key)` |
| public method | `public TomlValue at(int idx)` |
| public method | `public int size()` |
| public method | `public string _string_()` |
| public method | `public static TomlValue makeNull()` |
| public method | `public static TomlValue makeBool(bool x)` |
| public method | `public static TomlValue makeInt(int64 x)` |
| public method | `public static TomlValue makeDouble(double x)` |
| public method | `public static TomlValue makeString(string x)` |
| public method | `public static TomlValue makeArray()` |
| public method | `public static TomlValue makeTable()` |
| public method | `public static TomlValue makeDateTime(string iso)` |
| class | `class TomlParser` |
| private field | `private string text` |
| private field | `private int pos` |
| private field | `private int len` |
| private field | `private FinalList<string> currentPath` |
| private field | `private bool currentIsArrayTable` |
| public method | `public void _init_(string t)` |
| private method | `private bool eof()` |
| private method | `private char peek()` |
| private method | `private char next()` |
| private method | `private bool isDigit(char c)` |
| private method | `private void skipWs()` |
| private method | `private void skipWsAndNewlines()` |
| public method | `public TomlValue parse()` |
| private method | `private void setupPathRec(ref TomlValue cur, FinalList<string> path, int idx, bool isArrayTable)` |
| private method | `private void writeByPathRec(ref TomlValue cur, FinalList<string> path, int idx, TomlValue val)` |
| private method | `private FinalList<string> splitPath(string s)` |
| private method | `private string readKey()` |
| private method | `private FinalList<string> readKeyPath()` |
| private method | `private string readTablePath()` |
| private method | `private void skipToLineEnd()` |
| private method | `private TomlValue parseValue()` |
| private method | `private string readBasicString()` |
| private method | `private string readLiteralString()` |
| private method | `private string readMultilineBasicString()` |
| private method | `private string readMultilineLiteralString()` |
| private method | `private string readEscape()` |
| private method | `private string cpToUtf8(int cp)` |
| private method | `private bool tryDigits(int n)` |
| private method | `private int matchDateTime()` |
| private method | `private TomlValue parseBool()` |
| private method | `private TomlValue parseNumber()` |
| private method | `private TomlValue parseArray()` |
| private method | `private TomlValue parseInlineTable()` |
| fn | `TomlValue parse(string text)` |
| fn | `TomlValue parseFile(File file)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:urllib/_init_.v -->
#### `urllib/_init_.v`

> **Module** `Code.urllib` &middot; **File** `Lib/Code/urllib/_init_.v` &middot; **Loaded by** `using Code.urllib;`
>
> `urllib` – a small synchronous HTTP client. On Windows it uses WinHTTP; on Unix it shells out to the system `curl`. Every call hands you a `Response`, so checking the result is always the same.

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `int64 vox_http_get(string url)` |
| extern | `int64 vox_http_post(string url, string body, string contentType)` |
| extern | `int64 vox_http_get_with_headers(string url, Dict<string, string> headers)` |
| extern | `int64 vox_http_post_with_headers(string url, string body, Dict<string, string> headers)` |
| extern | `int64 vox_http_request(string method, string url, string body, Dict<string, string> headers)` |
| extern | `int vox_http_status(int64 h)` |
| extern | `string vox_http_body(int64 h)` |
| extern | `string vox_http_error(int64 h)` |
| extern | `List<int> vox_http_body_bytes(int64 h)` |
| extern | `string vox_http_header(int64 h, string name)` |
| extern | `Dict<string, string> vox_http_all_headers(int64 h)` |
| extern | `void vox_http_destroy(int64 h)` |
| extern | `void vox_http_set_timeout(int connectSec, int readSec)` |
| extern | `void vox_http_set_insecure(bool insecure)` |
| extern | `void vox_http_set_follow_redirects(bool v)` |
| extern | `void vox_http_set_user_agent(string ua)` |
| extern | `void vox_http_set_proxy(string host, int port)` |
| extern | `string vox_url_encode(string s)` |
| extern | `string vox_url_decode(string s)` |
| extern | `string vox_url_build_query(Dict<string, string> params)` |
| fn | `int _hexVal(char c)` |
| fn | `string urlEncode(string s)` |
| fn | `string urlDecode(string s)` |
| fn | `string base64Encode(string s)` |
| fn | `string hexOf(List<int> bytes)` |
| class | `class ParsedUrl` |
| public field | `public string scheme = ""` |
| public field | `public string userinfo = ""` |
| public field | `public string host = ""` |
| public field | `public int port = 0` |
| public field | `public string path = ""` |
| public field | `public string query = ""` |
| public field | `public string fragment = ""` |
| fn | `ParsedUrl parseUrl(string url)` |
| fn | `Dict<string, string> parseQuery(string query)` |
| fn | `string basicAuth(string user, string pass)` |
| fn | `string bearerAuth(string token)` |
| class | `class Response` |
| private field | `private int64 _handle = 0` |
| private field | `private bool _bytesLoaded = false` |
| private field | `private List<int> _bytesCache = []` |
| public field | `public int status = 0` |
| public field | `public string body = ""` |
| public field | `public string error = ""` |
| public field | `public bool valid = false` |
| public field | `public Dict<string, string> headers = {}` |
| public method | `public void _init_()` |
| public method | `public void _init_(int64 h)` |
| public method | `public void del()` |
| public method | `public List<int> bodyBytes()` |
| public method | `public bool isOk()` |
| public method | `public bool hasError()` |
| public method | `public string header(string name)` |
| public method | `public string contentType()` |
| public method | `public string location()` |
| public method | `public string _string_()` |
| fn | `void setTimeout(int connectSec, int readSec)` |
| fn | `void setInsecure(bool insecure)` |
| fn | `void followRedirects(bool on)` |
| fn | `void setUserAgent(string ua)` |
| fn | `void setProxy(string host, int port)` |
| fn | `void clearProxy()` |
| fn | `Response get(string url)` |
| fn | `Response getWith(string url, Dict<string, string> headers)` |
| fn | `Response get(string url, Dict<string, string> params)` |
| fn | `Response get(string url, FinalList<FinalList<string>> params)` |
| fn | `Response post(string url, string body, string contentType="application/x-www-form-urlencoded")` |
| fn | `Response postJson(string url, string jsonBody)` |
| fn | `Response postWith(string url, string body, Dict<string, string> headers)` |
| fn | `Response request(string method, string url, string body, Dict<string, string> headers)` |
| fn | `Response put(string url, string body, string contentType="application/json")` |
| fn | `Response patch(string url, string body, string contentType="application/json")` |
| fn | `Response del(string url)` |
| fn | `Response head(string url)` |

*C++ backing:* `urllibFor` &middot; *extern decls:* 20

<!-- FILE:window/_init_.v -->
#### `window/_init_.v`

> **Module** `Code.window` &middot; **File** `Lib/Code/window/_init_.v` &middot; **Loaded by** `using Code.window;`
>
> High-performance cross-platform 2D window rendering, events, collision, image, SVG, video, audio and gamepad library. It ships ready-made constants for message types, keys, mouse buttons, cursors and joystick buttons/axes, plus helpers for input, collisions and timing, so a small game or tool can start in a few lines. Handy entry points: `init` for a window, `draw` for shapes / text / media, `Clock` for delta time, and `Joystick` for gamepads.

| Kind | Signature |
|---|---|
| const/var | `const int QUIT = 1` |
| const/var | `const int DROP_FILE = 2` |
| const/var | `const int ANY_KEY = 3` |
| const/var | `const int MOUSE_MOVE = 4` |
| const/var | `const int MOUSE_LEFT = 1` |
| const/var | `const int MOUSE_RIGHT = 2` |
| const/var | `const int MOUSE_MIDDLE = 4` |
| const/var | `const int CURSOR_ARROW = 0` |
| const/var | `const int CURSOR_IBEAM = 1` |
| const/var | `const int CURSOR_HAND = 2` |
| const/var | `const int CURSOR_CROSS = 3` |
| const/var | `const int KEY_BACKSPACE = 8` |
| const/var | `const int KEY_TAB = 9` |
| const/var | `const int KEY_ENTER = 13` |
| const/var | `const int KEY_SHIFT = 16` |
| const/var | `const int KEY_CTRL = 17` |
| const/var | `const int KEY_ALT = 18` |
| const/var | `const int KEY_ESCAPE = 27` |
| const/var | `const int KEY_SPACE = 32` |
| const/var | `const int KEY_PAGEUP = 33` |
| const/var | `const int KEY_PAGEDOWN = 34` |
| const/var | `const int KEY_END = 35` |
| const/var | `const int KEY_HOME = 36` |
| const/var | `const int KEY_LEFT = 37` |
| const/var | `const int KEY_UP = 38` |
| const/var | `const int KEY_RIGHT = 39` |
| const/var | `const int KEY_DOWN = 40` |
| const/var | `const int KEY_DELETE = 46` |
| const/var | `const int KEY_0 = 48, KEY_1 = 49, KEY_2 = 50, KEY_3 = 51, KEY_4 = 52` |
| const/var | `const int KEY_5 = 53, KEY_6 = 54, KEY_7 = 55, KEY_8 = 56, KEY_9 = 57` |
| const/var | `const int KEY_A = 65, KEY_B = 66, KEY_C = 67, KEY_D = 68, KEY_E = 69, KEY_F = 70` |
| const/var | `const int KEY_G = 71, KEY_H = 72, KEY_I = 73, KEY_J = 74, KEY_K = 75, KEY_L = 76` |
| const/var | `const int KEY_M = 77, KEY_N = 78, KEY_O = 79, KEY_P = 80, KEY_Q = 81, KEY_R = 82` |
| const/var | `const int KEY_S = 83, KEY_T = 84, KEY_U = 85, KEY_V = 86, KEY_W = 87, KEY_X = 88` |
| const/var | `const int KEY_Y = 89, KEY_Z = 90` |
| const/var | `const int KEY_F1 = 112, KEY_F2 = 113, KEY_F3 = 114, KEY_F4 = 115, KEY_F5 = 116, KEY_F6 = 117` |
| const/var | `const int KEY_F7 = 118, KEY_F8 = 119, KEY_F9 = 120, KEY_F10 = 121, KEY_F11 = 122, KEY_F12 = 123` |
| const/var | `const int JOY_A = 0` |
| const/var | `const int JOY_B = 1` |
| const/var | `const int JOY_X = 2` |
| const/var | `const int JOY_Y = 3` |
| const/var | `const int JOY_BACK = 4` |
| const/var | `const int JOY_GUIDE = 5` |
| const/var | `const int JOY_START = 6` |
| const/var | `const int JOY_LEFT_STICK = 7` |
| const/var | `const int JOY_RIGHT_STICK = 8` |
| const/var | `const int JOY_LEFT_SHOULDER = 9` |
| const/var | `const int JOY_RIGHT_SHOULDER = 10` |
| const/var | `const int JOY_DPAD_UP = 11` |
| const/var | `const int JOY_DPAD_DOWN = 12` |
| const/var | `const int JOY_DPAD_LEFT = 13` |
| const/var | `const int JOY_DPAD_RIGHT = 14` |
| const/var | `const int JOY_AXIS_LEFT_X = 0` |
| const/var | `const int JOY_AXIS_LEFT_Y = 1` |
| const/var | `const int JOY_AXIS_RIGHT_X = 2` |
| const/var | `const int JOY_AXIS_RIGHT_Y = 3` |
| const/var | `const int JOY_AXIS_LEFT_TRIGGER = 4` |
| const/var | `const int JOY_AXIS_RIGHT_TRIGGER = 5` |
| extern block | `extern { ... }` |
| extern | `void vox_window_system_init()` |
| extern | `void vox_window_system_quit()` |
| extern | `int64 vox_window_create(int width, int height, string title, string iconPath, bool resizable)` |
| extern | `void vox_window_set_fullscreen(int64 handle, bool fullscreen)` |
| extern | `bool vox_window_is_fullscreen(int64 handle)` |
| extern | `void vox_window_fill(int64 handle, int r, int g, int b, int a)` |
| extern | `void vox_window_update(int64 handle)` |
| extern | `void vox_window_set_title(int64 handle, string title)` |
| extern | `void vox_window_close(int64 handle)` |
| extern | `bool vox_window_should_close(int64 handle)` |
| extern | `bool vox_window_poll_message(int msgType, int64 winHandle = 0)` |
| extern | `void vox_window_sleep(int ms)` |
| extern | `string vox_get_char_input()` |
| extern | `void vox_set_ime_pos(int64 winHandle, int x, int y)` |
| extern | `void vox_window_hide(int64 handle)` |
| extern | `void vox_window_show(int64 handle)` |
| extern | `bool vox_window_is_hidden(int64 handle)` |
| extern | `void vox_window_set_pos(int64 handle, int x, int y)` |
| extern | `void vox_set_clipboard(string text)` |
| extern | `string vox_get_clipboard()` |
| extern | `string vox_get_drop_path()` |
| extern | `int vox_get_any_key()` |
| extern | `int64 vox_joystick_create(int index)` |
| extern | `bool vox_joystick_is_connected(int64 handle)` |
| extern | `string vox_joystick_get_name(int64 handle)` |
| extern | `bool vox_joystick_get_button(int64 handle, int btn)` |
| extern | `double vox_joystick_get_axis(int64 handle, int axis)` |
| extern | `void vox_joystick_rumble(int64 handle, double lowFreq, double highFreq, int durationMs)` |
| extern | `void vox_joystick_destroy(int64 handle)` |
| extern | `bool vox_key_down(int keyCode)` |
| extern | `bool vox_key_up(int keyCode)` |
| extern | `bool vox_key_pressed(int keyCode)` |
| extern | `bool vox_key_repeated(int keyCode)` |
| extern | `int vox_mouse_x(int64 handle)` |
| extern | `int vox_mouse_y(int64 handle)` |
| extern | `void vox_mouse_set_pos(int64 handle, int x, int y)` |
| extern | `void vox_mouse_show_cursor(bool show)` |
| extern | `void vox_mouse_set_cursor(int cursorType)` |
| extern | `double vox_get_mouse_wheel_x()` |
| extern | `double vox_get_mouse_wheel_y()` |
| extern | `void vox_draw_rect(int64 handle, int x, int y, int w, int h, int r, int g, int b, int a, bool fill, int thickness)` |
| extern | `void vox_draw_round_rect(int64 handle, int x, int y, int w, int h, int radius, int r, int g, int b, int a, bool fill, int thickness)` |
| extern | `void vox_draw_circle(int64 handle, int x, int y, int radius, int r, int g, int b, int a, bool fill, int thickness)` |
| extern | `void vox_draw_line(int64 handle, int x1, int y1, int x2, int y2, int r, int g, int b, int a, int thickness)` |
| extern | `void vox_set_clip(int64 handle, int x, int y, int w, int h)` |
| extern | `void vox_reset_clip(int64 handle)` |
| extern | `void vox_draw_triangle(int64 handle, int x1, int y1, int x2, int y2, int x3, int y3, int r, int g, int b, int a, bool fill, int thickness)` |
| extern | `int64 vox_font_create(string fontPathOrName, int size, bool bold, bool italic)` |
| extern | `void vox_font_destroy(int64 fontHandle)` |
| extern | `int vox_measure_text_width(int64 winHandle, string text, int64 fontHandle)` |
| extern | `int vox_text_index_at_x(int64 winHandle, string text, int targetX, int64 fontHandle)` |
| extern | `void vox_draw_text(int64 handle, string text, int x, int y, int r, int g, int b, int a, int64 fontHandle, bool colorEmoji = false)` |
| extern | `int vox_text_char_count(string str)` |
| extern | `string vox_text_slice(string str, int start, int end)` |
| extern | `string vox_text_insert(string str, int index, string insertText)` |
| extern | `string vox_text_erase(string str, int start, int end)` |
| extern | `int vox_text_get_line_count(string text)` |
| extern | `string vox_text_get_line(string text, int lineIndex)` |
| extern | `int64 vox_history_create()` |
| extern | `void vox_history_destroy(int64 id)` |
| extern | `void vox_history_save(int64 id, string text, int cursor)` |
| extern | `bool vox_history_can_undo(int64 id)` |
| extern | `bool vox_history_can_redo(int64 id)` |
| extern | `string vox_history_undo_text(int64 id, string curText, int curCursor)` |
| extern | `int vox_history_undo_cursor(int64 id)` |
| extern | `string vox_history_redo_text(int64 id, string curText, int curCursor)` |
| extern | `int vox_history_redo_cursor(int64 id)` |
| extern | `int64 vox_image_load(string path)` |
| extern | `int vox_image_get_width(int64 handle)` |
| extern | `int vox_image_get_height(int64 handle)` |
| extern | `int64 vox_image_crop(int64 handle, int x, int y, int w, int h)` |
| extern | `void vox_image_destroy(int64 handle)` |
| extern | `void vox_draw_image(int64 handle, int64 imgHandle, int x, int y, int w, int h)` |
| extern | `void vox_draw_image_ex(int64 handle, int64 imgHandle, int x, int y, int w, int h, bool flipX, bool flipY, double angle)` |
| extern | `int64 vox_svg_load(string path)` |
| extern | `int vox_svg_get_width(int64 handle)` |
| extern | `int vox_svg_get_height(int64 handle)` |
| extern | `void vox_svg_destroy(int64 handle)` |
| extern | `void vox_draw_svg(int64 handle, int64 svgHandle, int x, int y, int w, int h)` |
| extern | `void vox_draw_svg_ex(int64 handle, int64 svgHandle, int x, int y, int w, int h, bool flipX, bool flipY, double angle)` |
| extern | `int64 vox_video_load(string path)` |
| extern | `void vox_video_play(int64 handle, bool loop)` |
| extern | `void vox_video_pause(int64 handle)` |
| extern | `void vox_video_resume(int64 handle)` |
| extern | `void vox_video_stop(int64 handle)` |
| extern | `void vox_video_update(int64 handle)` |
| extern | `int vox_video_get_width(int64 handle)` |
| extern | `int vox_video_get_height(int64 handle)` |
| extern | `bool vox_video_is_playing(int64 handle)` |
| extern | `void vox_video_destroy(int64 handle)` |
| extern | `void vox_draw_video(int64 winHandle, int64 videoHandle, int x, int y, int w, int h, int quality)` |
| extern | `int64 vox_video_get_frame(int64 handle)` |
| extern | `double vox_video_get_second(int64 handle)` |
| extern | `void vox_video_goto(int64 handle, int64 pos, string type)` |
| extern | `void vox_video_set_volume(int64 handle, double v)` |
| extern | `double vox_video_get_volume(int64 handle)` |
| extern | `void vox_video_set_speed(int64 handle, double s)` |
| extern | `double vox_video_get_speed(int64 handle)` |
| extern | `int64 vox_clock_create()` |
| extern | `void vox_clock_destroy(int handle)` |
| extern | `void vox_clock_reset(int handle)` |
| extern | `double vox_clock_tick(int handle, double target_fps)` |
| fn | `double mouseWheelX()` |
| fn | `double mouseWheelY()` |
| fn | `bool mouseWheelUp()` |
| fn | `bool mouseWheelDown()` |
| struct | `struct Color` |
| public field | `public int r` |
| public field | `public int g` |
| public field | `public int b` |
| public field | `public int a` |
| public method | `public void _init_()` |
| public method | `public void _init_(int r, int g, int b, int a=255)` |
| fn | `Color RGB(int r, int g, int b)` |
| fn | `Color RGB(tuple[int, int, int] rgb)` |
| fn | `Color RGBA(int r, int g, int b, int a)` |
| fn | `Color RGBA(tuple[int, int, int, int] rgba)` |
| class | `class Font` |
| private field | `private int64 handle` |
| public field | `public string name` |
| public field | `public int size` |
| public field | `public bool bold` |
| public field | `public bool italic` |
| public method | `public void _init_()` |
| public method | `public void _init_(string fontPathOrName, int size=18, bool bold=false, bool italic=false)` |
| public method | `public int64 getHandle()` |
| public method | `public int getSize()` |
| public method | `public void quit()` |
| const/var | `Font defaultFont = new Font()` |
| class | `class Joystick` |
| private field | `private int64 handle` |
| public field | `public int index` |
| public method | `public void _init_(int index=0)` |
| public method | `public bool isConnected()` |
| public method | `public string name()` |
| public method | `public bool button(int btnCode)` |
| public method | `public double axis(int axisCode)` |
| public method | `public void rumble(double lowFreq=0.5, double highFreq=0.5, int durationMs=200)` |
| public method | `public void _del_()` |
| class | `class Window` |
| private field | `private int64 handle` |
| private field | `private int width` |
| private field | `private int height` |
| private field | `private string title` |
| public method | `public self _init_()` |
| public method | `public self _init_(int width=800, int height=600, string title="Vox Window Application", string iconPath="")` |
| public method | `public self _init_(int width=800, int height=600, string title="Vox Window Application", string iconPath = "", bool resizable)` |
| public method | `public self _init_(int width=800, int height=600, string title="Vox Window Application", bool resizable)` |
| public method | `public int64 getHandle()` |
| public method | `public int getWidth()` |
| public method | `public int getHeight()` |
| public method | `public bool shouldClose()` |
| public method | `public void setTitle(string title)` |
| public method | `public void setFullscreen(bool fullscreen)` |
| public method | `public void hide()` |
| public method | `public void show()` |
| public method | `public bool isHidden()` |
| public method | `public void setPos(int x, int y)` |
| public method | `public bool isFullscreen()` |
| public method | `public void fill(Color color)` |
| public method | `public void update()` |
| public method | `public void quit()` |
| public method | `public void close()` |
| class | `class Image` |
| private field | `private int64 handle` |
| public field | `public bool flipX = false` |
| public field | `public bool flipY = false` |
| public field | `public double angle = 0.0` |
| public method | `public void _init_()` |
| public method | `public void _init_(int64 handle)` |
| public method | `public void _init_(string path)` |
| public method | `public void _init_(File file)` |
| public method | `public int64 getHandle()` |
| public method | `public int getWidth()` |
| public method | `public int getHeight()` |
| public method | `public Image crop(int x, int y, int width, int height)` |
| public method | `public Image slice(int x, int y, int width, int height)` |
| public method | `public void cropSelf(int x, int y, int width, int height)` |
| public method | `public void sliceSelf(int x, int y, int width, int height)` |
| public method | `public void quit()` |
| class | `class SVG` |
| private field | `private int64 handle` |
| public field | `public bool flipX = false` |
| public field | `public bool flipY = false` |
| public field | `public double angle = 0.0` |
| public method | `public void _init_()` |
| public method | `public void _init_(string path)` |
| public method | `public void _init_(File file)` |
| public method | `public int64 getHandle()` |
| public method | `public int getWidth()` |
| public method | `public int getHeight()` |
| public method | `public void quit()` |
| class | `class Video` |
| private field | `private int64 handle` |
| public method | `public void _init_()` |
| public method | `public void _init_(File file)` |
| public method | `public int64 getHandle()` |
| public method | `public void play(bool loop=false)` |
| public method | `public void pause()` |
| public method | `public void resume()` |
| public method | `public void stop()` |
| public method | `public void update()` |
| public method | `public int getWidth()` |
| public method | `public int getHeight()` |
| public method | `public bool isPlaying()` |
| public method | `public int getFrame()` |
| public method | `public double getSecond()` |
| public method | `public void goto(int pos, string type -> edit.Literal["frame", "second", "s"] & edit.Equal["frame", "second", "s"] = "frame")` |
| public method | `public void setVolume(double v)` |
| public method | `public double getVolume()` |
| public method | `public void setSpeed(double s)` |
| public method | `public double getSpeed()` |
| public method | `public void _del_()` |
| class | `class Draw` |
| public method | `public static void rect(Window win, int x, int y, int w, int h, Color color, bool fill=true, int thickness=1)` |
| public method | `public static void roundRect(Window win, int x, int y, int w, int h, int radius, Color color, bool fill=true, int thickness=1)` |
| public method | `public static void circle(Window win, int x, int y, int radius, Color color, bool fill=true, int thickness=1)` |
| public method | `public static void line(Window win, int x1, int y1, int x2, int y2, Color color, int thickness=1)` |
| public method | `public static void text(Window win, string text, int x, int y, Color color, bool colorEmoji = false)` |
| public method | `public static void text(Window win, string text, int x, int y, Color color, Font font)` |
| public method | `public static void text(Window win, string text, int x, int y, Color color, Font font, bool colorEmoji)` |
| public method | `public static void triangle(Window win, tuple[int, int] pos1, tuple[int, int] pos2, tuple[int, int] pos3, Color color, bool fill, int thickness=3)` |
| public method | `public static int measureText(Window win, string text)` |
| public method | `public static int measureText(Window win, string text, Font font)` |
| public method | `public static void image(Window win, Image? img, int x, int y, int w=0, int h=0)` |
| public method | `public static void svg(Window win, SVG? svgObj, int x, int y, int w=0, int h=0)` |
| public method | `public static void video(Window win, Video vid, int x, int y, int w=0, int h=0, int quality = 100)` |
| public method | `public static void setClip(Window win, int x, int y, int w, int h)` |
| public method | `public static void resetClip(Window win)` |
| const/var | `Draw draw = new Draw()` |
| class | `class Clock` |
| field | `int64 handle` |
| public method | `public self _init_()` |
| public method | `public void _del_()` |
| public method | `public void reset()` |
| public method | `public double tick(double targetFps=0.0)` |
| fn | `Window init(int width=800, int height=600, string title="Vox Window Application", string iconPath="", bool resizable=true)` |
| fn | `void quit()` |
| fn | `bool message(int msgType, Window? canvas = null)` |
| fn | `void sleep(int ms)` |
| fn | `string getCharInput()` |
| fn | `void setClipboard(string text)` |
| fn | `string getClipboard()` |
| fn | `string dropPath()` |
| fn | `int getAnyKey()` |
| fn | `bool keyDown(int keyCode)` |
| fn | `bool keyUp(int keyCode)` |
| fn | `bool pressed(int keyCode)` |
| fn | `bool keyRepeated(int keyCode)` |
| fn | `int mouseX(Window win)` |
| fn | `int mouseY(Window win)` |
| fn | `void setMousePos(Window win, int x, int y)` |
| fn | `void showCursor(bool show=true)` |
| fn | `void setCursor(int cursorType)` |
| fn | `bool isCollisionPointRect(int px, int py, int rx, int ry, int rw, int rh)` |
| fn | `bool isCollisionRectRect(int x1, int y1, int w1, int h1, int x2, int y2, int w2, int h2)` |
| fn | `bool isCollisionCircleCircle(int x1, int y1, int r1, int x2, int y2, int r2)` |

*C++ backing:* `voxWindowFor` &middot; *extern decls:* 102

<!-- FILE:window/audio.v -->
#### `window/audio.v`

> **Module** `Code.window.audio` &middot; **File** `Lib/Code/window/audio.v` &middot; **Loaded by** `using Code.window.audio;`
>
> Audio playback (Music and Sound) system for Vox Window. Play background music, or fire short sound effects at the right moment. Vox Window 的声音模块：Music 负责背景音乐，Sound 负责短音效，

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `int64 vox_music_load(string path)` |
| extern | `void vox_music_play(int64 handle, bool loop)` |
| extern | `void vox_music_pause(int64 handle)` |
| extern | `void vox_music_resume(int64 handle)` |
| extern | `void vox_music_stop(int64 handle)` |
| extern | `void vox_music_set_volume(int64 handle, int volume)` |
| extern | `void vox_music_destroy(int64 handle)` |
| extern | `int64 vox_sound_load(string path)` |
| extern | `void vox_sound_play(int64 handle)` |
| extern | `void vox_sound_stop(int64 handle)` |
| extern | `void vox_sound_destroy(int64 handle)` |
| class | `class Music` |
| private field | `private int64 handle` |
| public method | `public void _init_()` |
| public method | `public void _init_(File file)` |
| public method | `public void play(bool loop=false)` |
| public method | `public void pause()` |
| public method | `public void resume()` |
| public method | `public void stop()` |
| public method | `public void setVolume(int volume)` |
| public method | `public void destroy()` |
| class | `class Sound` |
| private field | `private int64 handle` |
| public method | `public void _init_()` |
| public method | `public void _init_(File file)` |
| public method | `public void play(bool loop=false)` |
| public method | `public void stop()` |
| public method | `public void destroy()` |

*C++ backing:* `voxWindowFor` &middot; *extern decls:* 11

<!-- FILE:window/screen.v -->
#### `window/screen.v`

> **Module** `Code.window.screen` &middot; **File** `Lib/Code/window/screen.v` &middot; **Loaded by** `using Code.window.screen;`
>
> A tiny screen/scene scaffold for Vox Window: one Screen is one scene with start, update and exit hooks, and a ScreenGroup drives a whole bunch of them together. Vox Window 里的小小「屏幕」骨架：一个 Screen 就是带 start、update、exit 的一段场景，

| Kind | Signature |
|---|---|
| class | `class Screen` |
| ctor | `self _init_()` |
| method | `void start()` |
| method | `void update()` |
| method | `void exit()` |
| class | `class ScreenGroup` |
| private field | `private List<Screen> _screens = []` |
| private field | `private bool _isOn = false` |
| ctor | `self _init_()` |
| method | `void add(/, *Screen screens)` |
| method | `void remove(/, *Screen screens)` |
| method | `void start()` |
| method | `void update()` |
| method | `void exit()` |
| method | `bool isOn() const` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:window/turtle.v -->
#### `window/turtle.v`

> **Module** `Code.window.turtle` &middot; **File** `Lib/Code/window/turtle.v` &middot; **Loaded by** `using Code.window.turtle;`
>
> Turtle graphics for Vox Window: drive a pen around with forward, turnLeft and friends, and every step is remembered so the whole trail can be redrawn later. Vox Window 的海龟绘图模块：用 forward、turnLeft 这些指令指挥一支笔走动，

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `double vox_math_sin(double x)` |
| extern | `double vox_math_cos(double x)` |
| extern | `double vox_math_pi()` |
| class | `class PenSegment` |
| public field | `public double x1, y1, x2, y2` |
| public field | `public window.Color color` |
| public field | `public int thickness` |
| public method | `public void _init_(double x1, double y1, double x2, double y2, window.Color c, int t)` |
| class | `class Pen` |
| private field | `private double x, y` |
| private field | `private double angle` |
| private field | `private double cursorSize = 6.0` |
| private field | `private bool isDown` |
| private field | `private bool isCursorShow = true` |
| private field | `private window.Color color` |
| private field | `private window.Color cursorColor` |
| private field | `private int thickness` |
| private field | `private List<PenSegment> path` |
| public method | `public void _init_(double startX = 0.0, double startY = 0.0)` |
| public method | `public void penDown()` |
| public method | `public void penUp()` |
| public method | `public void setColor(window.Color c)` |
| public method | `public void setCursorColor(window.Color c)` |
| public method | `public void setCursorSize(double size)` |
| public method | `public void showCursor(bool b)` |
| public method | `public void setThickness(int t)` |
| public method | `public void turnRight(double val)` |
| public method | `public void turnLeft(double val)` |
| public method | `public void forward(double val)` |
| public method | `public void backward(double val)` |
| public method | `public void goto(double newX, double newY)` |
| public method | `public void clear()` |
| public method | `public void draw(window.Window canvas)` |
| method | `void _startWith_()` |
| method | `void _endWith_()` |

*C++ backing:* `voxWindowFor` &middot; *extern decls:* 3

<!-- FILE:window/ui.v -->
#### `window/ui.v`

> **Module** `Code.window.ui` &middot; **File** `Lib/Code/window/ui.v` &middot; **Loaded by** `using Code.window.ui;`
>
> A friendly toolbox of ready-made widgets for Vox windows: themes, buttons, inputs, checkboxes, dropdowns, labels, color pickers, message boxes, progress bars, sliders, switches and list boxes. Point them at a window and they draw themselves 😊 Vox 窗口的小型控件工具箱：主题、按钮、输入框、复选框、下拉框、标签、颜色选择器、消息框、进度条、滑动条、开关和列表框。把它们放进窗口，它们就会自己画出来。

| Kind | Signature |
|---|---|
| const/var | `bool ui_dragging = false` |
| extern block | `extern { ... }` |
| extern | `int64 vox_image_create_hsv_palette(int w, int h)` |
| extern | `int64 vox_image_create_value_bar(int w, int h, int r, int g, int b)` |
| extern | `void vox_image_destroy_handle(int64 handle)` |
| extern | `void vox_draw_image(int64 winHandle, int64 imgHandle, int x, int y, int w, int h)` |
| extern | `string vox_system_messagebox(int64 winHandle, int type, string title, string message, List<string> buttons)` |
| extern | `bool vox_pump_os_messages()` |
| class | `class UITheme` |
| public field | `public Color normalBg` |
| public field | `public Color hoverBg` |
| public field | `public Color activeBg` |
| public field | `public Color disabledBg` |
| public field | `public Color textColor` |
| public field | `public Color disabledTextColor` |
| public field | `public Color borderColor` |
| public field | `public Color focusBorderColor` |
| public field | `public Color selectionBg` |
| public field | `public int borderRadius` |
| public method | `public void _init_()` |
| public method | `public void _init_(Color normalBg, Color hoverBg, Color activeBg, Color textColor, int borderRadius=6)` |
| public method | `public static UITheme light()` |
| public method | `public static UITheme dark()` |
| public method | `public static UITheme modernDark()` |
| const/var | `UITheme defaultUITheme = new UITheme()` |
| class | `class Button` |
| public field | `public int x, y, w, h` |
| public field | `public string text` |
| public field | `public bool enabled` |
| public field | `public Image bgImage` |
| public field | `public SVG bgSvg` |
| public field | `public UITheme theme` |
| public field | `public Font font` |
| private field | `private bool simulatedClick` |
| public method | `public void _init_(int x=0, int y=0, int width=120, int height=40, string text="", bool enabled=true)` |
| public method | `public void setFont(Font font)` |
| public method | `public void setImage(Image img)` |
| public method | `public void setSvg(SVG svgObj)` |
| public method | `public void setEnabled(bool enabled)` |
| public method | `public void setTheme(UITheme theme)` |
| public method | `public void click()` |
| public method | `public bool isHovered(Window canvas)` |
| public method | `public bool isPressed(Window canvas)` |
| public method | `public bool isClicked(Window canvas)` |
| public method | `public void draw(Window canvas)` |
| class | `class Input` |
| public field | `public int x, y, w, h` |
| public field | `public string text` |
| public field | `public string placeholder` |
| public field | `public bool isFocused` |
| public field | `public bool isPassword` |
| public field | `public bool isMultiLine` |
| public field | `public bool isReadOnly` |
| public field | `public int readOnlyStart` |
| public field | `public int readOnlyEnd` |
| public field | `public UITheme theme` |
| public field | `public Font font` |
| public field | `public int cursorIndex` |
| public field | `public int selectAnchor` |
| public field | `public int scrollOffset` |
| public field | `public int scrollY` |
| public field | `public int lineHeight` |
| public field | `public int blinkSpeed` |
| public field | `public int cursorWidth` |
| public field | `public Color cursorColor` |
| public field | `public Image cursorImage` |
| public field | `public SVG cursorSvg` |
| public field | `public bool allowSelectAll` |
| public field | `public bool allowUndoRedo` |
| public field | `public int tabSpaces` |
| private field | `private int64 historyHandle` |
| private field | `private int blinkTimer` |
| private field | `private bool isDragging` |
| public method | `public void _init_(int x=0, int y=0, int width=200, int height=40, string placeholder="请输入内容...", bool isMultiLine=false, bool allowSelectAll=true, bool allowUndoRedo=true, int tabSpaces=4)` |
| public method | `public void setFont(Font font)` |
| public method | `public void setPassword(bool pwd)` |
| public method | `public void setReadOnly(bool ro)` |
| public method | `public void setTheme(UITheme theme)` |
| public method | `public void setReadOnlyRange(int start, int end, bool ro=true)` |
| public method | `public bool isPosReadOnly(int pos)` |
| public method | `public bool isRangeReadOnly(int start, int end)` |
| public method | `public void setBlinkSpeed(int speed)` |
| public method | `public void setCursorImage(Image img)` |
| public method | `public void setCursorSvg(SVG svgObj)` |
| public method | `public string getText()` |
| public method | `public void setText(string val)` |
| public method | `public int getCursorPos()` |
| public method | `public void setCursorPos(int pos)` |
| public method | `public void insertAt(int index, string insertText)` |
| public method | `public bool hasSelection()` |
| public method | `public int getSelectionStart()` |
| public method | `public int getSelectionEnd()` |
| public method | `public void selectAll()` |
| private method | `private void saveStateForUndo()` |
| public method | `public void undo()` |
| public method | `public void redo()` |
| public method | `public void deleteSelection()` |
| private method | `private int getCharIndexAtMouse(Window canvas, int mx, int my)` |
| public method | `public void update(Window canvas)` |
| public method | `public void draw(Window canvas)` |
| class | `class Checkbox` |
| public field | `public int x, y, size` |
| public field | `public string label` |
| public field | `public bool checked` |
| public field | `public UITheme theme` |
| public field | `public Font font` |
| public method | `public void _init_(int x=0, int y=0, string label="", bool isChecked=false)` |
| public method | `public void setFont(Font font)` |
| public method | `public bool isChecked()` |
| public method | `public void setChecked(bool val)` |
| public method | `public void setTheme(UITheme theme)` |
| public method | `public void update(Window canvas)` |
| public method | `public void draw(Window canvas)` |
| class | `class Select` |
| public field | `public int x, y, w, h` |
| public field | `public List<string> options` |
| public field | `public int selectedIndex` |
| public field | `public bool isOpen` |
| public field | `public UITheme theme` |
| public field | `public Font font` |
| public method | `public void _init_(int x=0, int y=0, int width=160, int height=40)` |
| public method | `public void setFont(Font font)` |
| public method | `public void setTheme(UITheme theme)` |
| public method | `public void addOption(string option)` |
| public method | `public string getSelected()` |
| public method | `public void update(Window canvas)` |
| public method | `public void draw(Window canvas)` |
| class | `class Label` |
| public field | `public int x, y, w, h` |
| public field | `public string text` |
| public field | `public int fontSize` |
| public field | `public Color color` |
| public field | `public int textAlign` |
| public field | `public int maxLines` |
| public field | `public bool visible` |
| public field | `public UITheme theme` |
| public field | `public string accessibilityLabel` |
| public field | `public string id` |
| public field | `public Font font` |
| public method | `public void _init_(int x=0, int y=0, int width=200, int height=24, string text="")` |
| public method | `public void setTextSize(int size)` |
| public method | `public void setFontSize(int size)` |
| public method | `public void setText(string val)` |
| public method | `public void draw(Window canvas)` |
| class | `class ColorPicker` |
| public field | `public int x, y, w, h` |
| public field | `public bool onlyWindow` |
| public field | `public Color selectedColor` |
| public field | `public UITheme theme` |
| public field | `public Font font` |
| public field | `public List<Color> presetColors` |
| public field | `public int cols` |
| public field | `public int cellSize` |
| public field | `public int padding` |
| private field | `private int r, g, b` |
| private field | `private int curH, curS, curV` |
| private field | `private bool isDraggingPalette` |
| private field | `private bool isDraggingValue` |
| private field | `private Input inputHex` |
| private field | `private Input inputR` |
| private field | `private Input inputG` |
| private field | `private Input inputB` |
| public method | `public void _init_(int x=0, int y=0, int width=260, bool onlyWindow=false)` |
| public method | `public Color getColor()` |
| public method | `public void setTheme(UITheme theme)` |
| public method | `public void update(Window canvas)` |
| public method | `public void draw(Window canvas)` |
| private method | `private void updateInline(Window canvas)` |
| private method | `private void drawInline(Window canvas)` |
| private method | `private void openAdvancedWindow()` |
| private method | `private void syncInputsFromColor()` |
| private method | `private int parseInt(string s, int def)` |
| private method | `private int hexToInt(string s, int start)` |
| private method | `private int hexChar(char c)` |
| private method | `private string toHex(int v)` |
| private method | `private void rgbToHsv(int ir, int ig, int ib)` |
| private method | `private Color hsvToRgb(int h, int s, int v)` |
| class | `class MessageBox` |
| private method | `private static string show(Window canvas, string title, string msgText, List<string> buttons, UITheme theme, int posX=-1, int posY=-1)` |
| public method | `public static string info(Window canvas, string title, string msgText, List<string> buttons, UITheme customTheme=null, int posX=-1, int posY=-1)` |
| public method | `public static string error(Window canvas, string title, string msgText, List<string> buttons, UITheme customTheme=null, int posX=-1, int posY=-1)` |
| public method | `public static string warning(Window canvas, string title, string msgText, List<string> buttons, UITheme customTheme=null, int posX=-1, int posY=-1)` |
| public method | `public static string succeed(Window canvas, string title, string msgText, List<string> buttons, UITheme customTheme=null, int posX=-1, int posY=-1)` |
| class | `class SystemMessageBox` |
| public field | `public static int TYPE_INFO = 0x00000001` |
| public field | `public static int TYPE_WARNING = 0x00000002` |
| public field | `public static int TYPE_ERROR = 0x00000010` |
| private method | `private static string show(Window canvas, int type, string title, string msgText, List<string> buttons)` |
| public method | `public static string info(Window canvas, string title, string msgText, List<string> buttons)` |
| public method | `public static string warning(Window canvas, string title, string msgText, List<string> buttons)` |
| public method | `public static string error(Window canvas, string title, string msgText, List<string> buttons)` |
| class | `class ProgressBar` |
| public field | `public int x, y, w, h` |
| public field | `public float value` |
| public field | `public bool showText` |
| public field | `public bool vertical` |
| public field | `public UITheme theme` |
| public field | `public Font font` |
| public field | `public int borderRadius` |
| public method | `public void _init_(int x=0, int y=0, int width=200, int height=20, float val=0.0, bool showText=true, bool vertical=false)` |
| public method | `public void setValue(float val)` |
| public method | `public float getValue()` |
| public method | `public void setFont(Font font)` |
| public method | `public void setTheme(UITheme theme)` |
| public method | `public void draw(Window canvas)` |
| class | `class Slider` |
| public field | `public int x, y, w, h` |
| public field | `public float minValue` |
| public field | `public float maxValue` |
| public field | `public float value` |
| public field | `public bool vertical` |
| public field | `public UITheme theme` |
| private field | `private bool isDragging` |
| private field | `private int knobRadius` |
| public method | `public void _init_(int x=0, int y=0, int width=200, float min=0.0, float max=1.0, float val=0.0, bool vertical=false)` |
| public method | `public void setValue(float val)` |
| public method | `public float getValue()` |
| public method | `public void setRange(float min, float max)` |
| public method | `public void setTheme(UITheme theme)` |
| public method | `public void update(Window canvas)` |
| public method | `public void draw(Window canvas)` |
| class | `class Switch` |
| public field | `public int x, y, w, h` |
| public field | `public bool checked` |
| public field | `public UITheme theme` |
| private field | `private float animProgress` |
| private field | `private bool isDragging` |
| public method | `public void _init_(int x=0, int y=0, int width=50, bool isChecked=false)` |
| public method | `public void setChecked(bool state)` |
| public method | `public bool isChecked()` |
| public method | `public void toggle()` |
| public method | `public void setTheme(UITheme theme)` |
| private field | `private int dragStartX` |
| private field | `private bool isActuallyMoving` |
| public method | `public void update(Window canvas)` |
| public method | `public void draw(Window canvas)` |
| class | `class ListItem` |
| public field | `public string text` |
| public field | `public window.Image? iconImage` |
| public field | `public window.SVG? iconSvg` |
| public field | `public bool selected` |
| public field | `public bool selectable` |
| public method | `public void _init_(string text, window.Image? img = null, window.SVG? svg = null, bool selectable = true)` |
| class | `class ListBox` |
| public field | `public int x, y, w, h` |
| public field | `public UITheme theme` |
| public field | `public Font font` |
| public field | `public List<ListItem> items` |
| public field | `public bool enableShiftSelect` |
| public field | `public bool enableAltSelect` |
| private field | `private float scrollOffset` |
| private field | `private int itemHeight` |
| private field | `private int lastSelectedIndex` |
| private field | `private bool isDraggingScrollbar` |
| private field | `private int dragStartY` |
| private field | `private float dragStartScroll` |
| public method | `public void _init_(int x=0, int y=0, int width=200, int height=300, bool shiftSel=false, bool altSel=false)` |
| public method | `public void setMultiSelect(bool shift, bool alt)` |
| public method | `public void addItem(string text, window.Image? img = null, window.SVG? svg = null, bool selectable = true)` |
| public method | `public FinalList<ListItem> getSelectedItems()` |
| public method | `public FinalList<string> getSelectedTexts()` |
| public method | `public void update(Window canvas)` |
| public method | `public void draw(Window canvas)` |

*C++ backing:* `voxWindowFor` &middot; *extern decls:* 6

<!-- FILE:xml.v -->
#### `xml.v`

> **Module** `Code.xml` &middot; **File** `Lib/Code/xml.v` &middot; **Loaded by** `using Code.xml;`
>
> An XML parser and serializer: elements, text, comments, CDATA and processing instructions, with attribute helpers and pretty or compact output. 😊 What you get:

| Kind | Signature |
|---|---|
| class | `class XmlNode` |
| public field | `public int kind` |
| public field | `public string tagName` |
| public field | `public Dict<string, string> attrs` |
| public field | `public List<XmlNode> children` |
| public field | `public string text` |
| public method | `public void _init_()` |
| public method | `public static XmlNode makeElement(string name)` |
| public method | `public static XmlNode makeText(string t)` |
| public method | `public static XmlNode makeComment(string t)` |
| public method | `public static XmlNode makeCDATA(string t)` |
| public method | `public static XmlNode makePI(string target, string data)` |
| public method | `public bool isElement()` |
| public method | `public bool isText()` |
| public method | `public bool isComment()` |
| public method | `public bool isCDATA()` |
| public method | `public bool isPI()` |
| public method | `public string attr(string key)` |
| public method | `public bool hasAttr(string key)` |
| public method | `public void setAttr(string key, string value)` |
| public method | `public void removeAttr(string key)` |
| public method | `public FinalList<string> attrNames()` |
| public method | `public int size()` |
| public method | `public XmlNode at(int i)` |
| public method | `public XmlNode get(string name)` |
| public method | `public List<XmlNode> getAll(string name)` |
| public method | `public FinalList<string> childNames()` |
| public method | `public string content()` |
| public method | `public XmlNode add(XmlNode child)` |
| public method | `public XmlNode addText(string t)` |
| public method | `public string stringify()` |
| public method | `public string stringify(int indent)` |
| public method | `public string stringifyCompact()` |
| private method | `private string _serialize(int depth, int indent)` |
| public method | `public static string escapeText(string s)` |
| public method | `public static string escapeAttr(string s)` |
| private method | `private static bool _isAllWhitespace(string s)` |
| public method | `public static string _pad(int depth, int indent)` |
| class | `class XmlParser` |
| private field | `private string text` |
| private field | `private int pos` |
| private field | `private int len` |
| public method | `public void _init_(string t)` |
| private method | `private bool eof()` |
| private method | `private char peek()` |
| private method | `private char next()` |
| private method | `private bool startsWith(string s)` |
| private method | `private void skip(int n)` |
| private method | `private void skipWs()` |
| private method | `private void expect(string s)` |
| public method | `public XmlNode parse()` |
| private method | `private XmlNode parseElement()` |
| private method | `private XmlNode parseComment()` |
| private method | `private XmlNode parseCDATA()` |
| private method | `private XmlNode parsePI()` |
| private method | `private string parseName()` |
| private method | `private string parseAttrValue(char quote)` |
| private method | `private XmlNode parseText()` |
| private method | `private string parseEntity()` |
| private method | `private string _cpToUtf8(int cp)` |
| fn | `XmlNode parse(string text)` |
| fn | `XmlNode parseFile(File file)` |
| fn | `void writeFile(File file, XmlNode node)` |
| fn | `void writeFileCompact(File file, XmlNode node)` |
| fn | `string stringify(XmlNode node)` |
| fn | `string stringifyCompact(XmlNode node)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:yaml.v -->
#### `yaml.v`

> **Module** `Code.yaml` &middot; **File** `Lib/Code/yaml.v` &middot; **Loaded by** `using Code.yaml;`
>
> A YAML subset parser and serializer: maps, lists, scalars, inline collections and comments, with pretty or compact output. ✨ Supported:

| Kind | Signature |
|---|---|
| class | `class YamlValue` |
| public field | `public int kind` |
| public field | `public bool b` |
| public field | `public int64 i` |
| public field | `public double d` |
| public field | `public string s` |
| public field | `public List<YamlValue> lst` |
| public field | `public Dict<string, YamlValue> mp` |
| public method | `public void _init_()` |
| public method | `public static YamlValue makeNull()` |
| public method | `public static YamlValue makeBool(bool x)` |
| public method | `public static YamlValue makeInt(int64 x)` |
| public method | `public static YamlValue makeDouble(double x)` |
| public method | `public static YamlValue makeString(string x)` |
| public method | `public static YamlValue makeList()` |
| public method | `public static YamlValue makeMap()` |
| public method | `public bool isNull()` |
| public method | `public bool isBool()` |
| public method | `public bool isInt()` |
| public method | `public bool isDouble()` |
| public method | `public bool isString()` |
| public method | `public bool isList()` |
| public method | `public bool isMap()` |
| public method | `public bool asBool()` |
| public method | `public int64 asInt()` |
| public method | `public double asDouble()` |
| public method | `public string asString()` |
| public method | `public YamlValue get(string key)` |
| public method | `public bool has(string key)` |
| public method | `public YamlValue at(int idx)` |
| public method | `public int size()` |
| public method | `public void set(string key, YamlValue v)` |
| public method | `public void add(YamlValue v)` |
| public method | `public List<string> keys()` |
| public method | `public string stringify()` |
| public method | `public string stringifyCompact()` |
| private method | `private string _serialize(int depth, int indent)` |
| private method | `private static string _pad(int depth, int indent)` |
| private method | `private static string _quoteIfNeeded(string s)` |
| class | `class YamlParser` |
| private field | `private FinalList<string> lines` |
| private field | `private int idx` |
| public method | `public void _init_(string text)` |
| private method | `private FinalList<string> _split(string text)` |
| private method | `private string _stripComment(string line)` |
| private method | `private int _indentOf(string line)` |
| private method | `private string _trim(string s)` |
| private method | `private void _skipBlank()` |
| private method | `private int _findMapColon(string s)` |
| private method | `private string _unquote(string s)` |
| private method | `private string _unescapeDouble(string s)` |
| public method | `public YamlValue parse()` |
| private method | `private YamlValue _parseNode(int parentIndent)` |
| private method | `private YamlValue _parseMap(int indent)` |
| private method | `private YamlValue _parseList(int indent)` |
| private method | `private YamlValue _parseMapInline(int listIndent, string firstContent)` |
| private method | `private YamlValue _parseScalarOrInline(string s)` |
| private method | `private bool _isInt(string s)` |
| private method | `private bool _isFloat(string s)` |
| private method | `private YamlValue _parseInlineList(string s)` |
| private method | `private YamlValue _parseInlineMap(string s)` |
| private method | `private FinalList<string> _splitTop(string s, char delim)` |
| fn | `YamlValue parse(string text)` |
| fn | `YamlValue parseFile(File file)` |
| fn | `void writeFile(File file, YamlValue v)` |
| fn | `void writeFileCompact(File file, YamlValue v)` |
| fn | `string stringify(YamlValue v)` |
| fn | `string stringifyCompact(YamlValue v)` |

*C++ backing:* none &middot; *extern decls:* 0

<!-- FILE:ziplib/_init_.v -->
#### `ziplib/_init_.v`

> **Module** `Code.ziplib` &middot; **File** `Lib/Code/ziplib/_init_.v` &middot; **Loaded by** `using Code.ziplib;`
>
> `ziplib` – read and write ZIP archives through a small handle-based API, powered by miniz. `ziplib`——基于 miniz 的 ZIP 归档读写，小巧的句柄式 API。

| Kind | Signature |
|---|---|
| extern block | `extern { ... }` |
| extern | `int64 vox_zip_open(string path, string mode)` |
| extern | `int64 vox_zip_open_from_memory(List<byte> data, string mode)` |
| extern | `void vox_zip_close(int64 handle)` |
| extern | `FinalList<string> vox_zip_list(int64 handle)` |
| extern | `bool vox_zip_contains(int64 handle, string entry)` |
| extern | `string vox_zip_get_info(int64 handle, string entry)` |
| extern | `string vox_zip_read_text(int64 handle, string entry)` |
| extern | `List<byte> vox_zip_read_bytes(int64 handle, string entry)` |
| extern | `void vox_zip_write_text(int64 handle, string entry, string content)` |
| extern | `void vox_zip_write_bytes(int64 handle, string entry, List<byte> data)` |
| extern | `void vox_zip_add_file(int64 handle, string srcPath, string archivePath)` |
| extern | `void vox_zip_extract(int64 handle, string entry, string destPath)` |
| extern | `void vox_zip_extract_all(int64 handle, string destDir)` |
| class | `class ZipEntry` |
| public field | `public string path` |
| public field | `public int64 size` |
| public field | `public int64 compressedSize` |
| public field | `public bool isDir` |
| public field | `public int64 mtime` |
| public method | `public self _init_(string p, int64 s, int64 cs, bool d, int64 m)` |
| class | `class Zip` |
| private field | `private int64 _handle` |
| public method | `public self _init_(File path)` |
| public method | `public self _init_(File path, string mode -> edit.Equal["r", "W"] & edit.Literal["r", "w"])` |
| public method | `public self _init_(List<byte> data)` |
| public method | `public void _del_()` |
| public method | `public void _startWith_()` |
| public method | `public void _endWith_()` |
| public method | `public bool isOpen()` |
| public method | `public FinalList<ZipEntry> list()` |
| public method | `public bool contains(string archivePath)` |
| public method | `public ZipEntry? get(string archivePath)` |
| public method | `public string readText(string archivePath)` |
| public method | `public List<byte> readBytes(string archivePath)` |
| public method | `public void writeText(string archivePath, string content)` |
| public method | `public void writeBytes(string archivePath, List<byte> data)` |
| public method | `public void addFile(File src, string archivePath)` |
| public method | `public void extract(string archivePath, File dest)` |
| public method | `public void extractAll(File destDir)` |

*C++ backing:* `ziplibFor` &middot; *extern decls:* 13

---

## 4. Doc-comment conventions

### 4.1 Rules actually followed

| Rule | Detail |
|---|---|
| Block form | `/- … -/`, immediately above the declaration; also used for one-liners: `/- 返回当前嵌入的 Lua 版本。 -/` (`lua/_init_.v:69`) |
| Bilingual | English paragraph, then a Chinese paragraph, usually in the same block. Many blocks separate them with `**中文**` or `# 中文` |
| Structured sections | English `Args:` / `Returns:` / `Raises:`; Chinese `参数：` / `返回：` / `异常：` — Chinese uses the **full-width colon U+FF1A** |
| Item format | ` - name (type): description` (English) / ` - name (type)：description` (Chinese) |
| Markdown inside | `#`/`##`/`###` headings, `**bold**`, fenced ```vox blocks, bullet lists, emoji |
| `//` comments | section banners (`// ============ 级别常量 ============`), one-line notes on constants, trailing remarks. **Never** structured |
| `/* … */` | accepted by the lexer, unused in Lib |
| Positional docs | usually on the class, not repeated on every `_init_` overload |

The doc block of a declaration is the *nearest preceding* `/- … -/`; there is no `@doc` tag and no
blank-line convention that would break attachment (a blank line between block and declaration does
occur but is rare).

### 4.2 Representative examples

**(a) Fully structured, bilingual — `_init_.v:12-35`, `range`**

```
/-
Builds an integer list from 0 up to `startOrN - 1` in one-argument mode, or from
`startOrN` up to `end - 1` when more arguments are given.

Args:
 - startOrN (int): the stop value in one-argument mode, the start value otherwise
 - end (int): exclusive end value; keep 0 for one-argument mode
 - step (int): distance between neighbours; 0 gives an empty list

Returns:
 - FinalList<int>: the generated sequence

生成 0..startOrN-1（单参数）或 startOrN..end-1（多参数）的整数序列。
...
参数：
 - startOrN (int)：单参数模式下是终点，多参数模式下是起点
...
返回：
 - FinalList<int>：生成的整数序列 😊
-/
FinalList<int> range(int startOrN, int end=0, int step=1)
```

**(b) Structured with `Raises:` — `edit.v:25-42`, `Range._init_`**

```
/-
Set up a range check for one number.
Args:
 - number (int): the value to check
 - minNumber (int): smallest allowed value, inclusive
 - maxNumber (int): largest allowed value, inclusive
Raises:
 - ValueException: when number is outside the range

为一个数字建立区间校验。
参数：
 - number (int)：待检查的值
...
异常：
 - ValueException：number 超出区间时抛出
-/
self _init_(int number, int minNumber, int maxNumber)
```

**(c) Chinese-only, machine readable — `math.v:34-41`, `sqrt`**

```
/-
Square root by Newton's method; a negative input returns 0.
用牛顿迭代法求平方根，负数返回 0。
参数：
 - x (double)：要开方的数
返回：
 - double：平方根
-/
double sqrt(double x)
```

**(d) Free prose, no markers — `lua/_init_.v:74-76`** (class docs are prose only in `lua`,
`window/ui.v`, `ziplib`, `re`).

### 4.3 Coverage per file (counts of section markers)

| File | `Args:` | `Returns:` | `Raises:` | `参数：` | `返回：` | `异常：` | Verdict |
|---|---|---|---|---|---|---|---|
| `_init_.v` | 17 | 13 | 0 | 17 | 13 | 0 | EN+ZH structured |
| `argparse.v` | 21 | 22 | 0 | 21 | 22 | 0 | EN+ZH structured |
| `asyncio.v` | 1 | 1 | 0 | 1 | 1 | 0 | EN+ZH |
| `cryptolib/_init_.v` | 2 | 2 | 0 | 2 | 2 | 0 | EN+ZH |
| `csv.v` | 11 | 11 | 2 | 11 | 11 | 2 | EN+ZH structured |
| `dynamic.v` | 14 | 13 | 3 | 14 | 13 | 3 | EN+ZH structured |
| `edit.v` | 9 | 0 | 7 | 9 | 0 | 7 | EN+ZH, `Raises` only |
| `encoding.v` | 10 | 10 | 4 | 10 | 10 | 4 | EN+ZH structured |
| `hash.v` | 3 | 3 | 0 | 3 | 3 | 0 | EN+ZH |
| `ini.v` | 13 | 11 | 2 | 13 | 11 | 2 | EN+ZH structured |
| `json.v` | 17 | 23 | 3 | 17 | 23 | 3 | EN+ZH structured |
| `log.v` | 0 | 0 | 0 | 15 | 4 | 1 | ZH only, partial |
| `lua/_init_.v` | 0 | 0 | 0 | 0 | 0 | 0 | **none** (prose only) |
| `math.v` | 0 | 0 | 0 | 32 | 34 | 0 | ZH only |
| `path/_init_.v` | 13 | 24 | 0 | 13 | 24 | 0 | EN+ZH structured |
| `pathlib/_init_.v` | 13 | 24 | 0 | 13 | 24 | 0 | identical copy of `path` |
| `random.v` | 0 | 0 | 0 | 2 | 0 | 0 | sparse ZH |
| `re.v` | 0 | 0 | 0 | 11 | 12 | 0 | ZH only |
| `system/_init_.v` | 45 | 60 | 0 | 45 | 60 | 0 | EN+ZH structured |
| `thread.v` | 0 | 0 | 0 | 3 | 1 | 0 | sparse ZH |
| `time.v` | 0 | 0 | 0 | 3 | 5 | 0 | sparse ZH/EN mix |
| `timer.v` | 0 | 0 | 0 | 0 | 1 | 0 | almost none |
| `toml.v` | 0 | 0 | 0 | 4 | 3 | 3 | sparse ZH |
| `urllib/_init_.v` | 27 | 26 | 0 | 27 | 26 | 0 | EN+ZH structured |
| `window/_init_.v` | 48 | 53 | 4 | 48 | 53 | 4 | EN+ZH structured |
| `window/audio.v` | 3 | 0 | 0 | 3 | 0 | 0 | sparse |
| `window/screen.v` | 2 | 1 | 0 | 2 | 1 | 0 | sparse |
| `window/turtle.v` | 11 | 0 | 0 | 11 | 0 | 0 | Args only |
| `window/ui.v` | 60 | 28 | 0 | 60 | 28 | 0 | EN+ZH structured |
| `xml.v` | 0 | 0 | 0 | 5 | 3 | 3 | sparse ZH |
| `yaml.v` | 0 | 0 | 0 | 6 | 3 | 1 | sparse ZH |
| `ziplib/_init_.v` | 13 | 6 | 0 | 13 | 6 | 0 | EN+ZH |

**18 of 32** files have symmetric English/Chinese structured sections — that is the reliable
subset. Everything else is prose or Chinese-only.

### 4.4 Anomalies the doc parser must survive

1. **`/- … -/` used as an inline comment** inside bodies: `window/screen.v:28, 39, 50`
   (`/- call at the beginning -/`). Must only be attached to a declaration when the block is
   top-level or a direct class member.
2. **Code fences inside doc blocks** contain `using Code;` and `using Code.math;`
   (`log.v:23-55`, `urllib/_init_.v:6-23`, `window/_init_.v`, `my` examples). Strip fenced blocks
   before scanning for `using`.
3. **Markdown headings** at the start of module docs (`## math (module)`, `# Lua (module)`,
   `## Screen (module)`) would otherwise be mistaken for structure.
4. **Section markers inside code examples**: `log.v` examples mention `mode`/`Args` words.
5. **Missing `Returns:` for functions that do return** (`window/turtle.v`, `edit.v`,
   `window/audio.v`) and `返回：` without `参数：` for zero-arg functions (`time.v`).
6. **Full-width vs half-width colons**: `参数：` (U+FF1A) dominates but `参数:` also appears; the
   English headings are sometimes `Arguments:`/`Parameters:` and `Return:` (singular).
7. **Mojibake**: the generated C++ headers carry GBK-read-as-UTF-8 comments (`寮曞叆…`). The `.v`
   files are clean UTF-8 (BOM-less); one `.v` had a BOM in an experiment and the lexer choked, so
   strip BOMs when reading.
8. **Indentation is not reliable**: `window/*.v` uses TABs, everything else 4 spaces; `urllib` and
   `system` contain mis-indented `}` that break naive brace-by-indent heuristics. Use brace depth.

---

## 5. Language features the LSP must model

### 5.1 Magic methods (name-synthesised operators)

Enforced in `checkClassMagicMethods` (`Parser.h:9820-9932`); all are ordinary methods with
reserved names.

| Method | Arity / type | Effect |
|---|---|---|
| `_init_(…)` | any overloads; `self _init_` or `void _init_`; may be declared without a body (`window/screen.v:18`) | constructor; `new X(args)` |
| `_new_(T v)` | exactly 1 param | `new X(v)` becomes a conversion to the param's type (factory); recorded in `_classNewTargetType` |
| `_del_()` | 0 params, returns `void` | destructor |
| `_string_()` | 0 params, returns `string` | string conversion for `+`, printing, `Debug.log` |
| `_bool_()` | 0 params, returns `bool` | truthiness in `if`/`while` |
| `_eq_ _ne_ _lt_ _le_ _gt_ _ge_` | 1 param of the same class, returns `bool` | comparison operators |
| `_add_ _sub_ _mul_ _div_ _mod_` | 1 param of the same class, returns the class | arithmetic operators |
| `_startWith_()` / `_endWith_()` | 0 params, non-static; a class that has **both** becomes a `with`-able type (`_classesWithWith`, `Parser.h:5556-5564`) | hooks for `with (obj) { … }`, i.e. `__enter__`/`__exit__` |
| `vox_type_name`, `vox_is_type`, `toString` (structs) | synthesised, not written by the user | always offered by completion |

Used in Lib: `_init_` (everywhere), `_del_` (`lua`, `window` `Video`/`Clock`, `ziplib`),
`_string_` (`File`, `JsonValue`, `TomlValue`, `IniFile`, `Path`, `ParsedUrl`, `DynamicInt`,
`DynamicDouble`), `_add_/_sub_/_mul_/_div_/_neg_` and `_eq_` (`math` vectors,
`dynamic`), `_startWith_`/`_endWith_` (`window.turtle.Pen`, `ziplib.Zip`), `_bool_` (none).

### 5.2 Annotations, signals, appendable classes, `modify`

Parsed but **absent from the entire standard library** (grep over `Lib/Code/**/*.v` finds zero
`@`-annotations, zero `signal`, zero `CanAppend`/`Append`, zero `interface`/`enum`, exactly one
`struct` — `window.Color`). The LSP still needs them for user code.

| Syntax | Grammar | Notes |
|---|---|---|
| `@attr`, `@attr(args)` | `parseAttributes` (`Parser.h:5449`), applied to classes, structs, functions, top-level vars and class members | attribute names may be dotted and are alias-expanded; `@reactive` is the documented one |
| `@reactive T x = …;` | annotation on a variable → `Reactive<T>` | `@reactive` on a **parameter** means `Reactive<T>&` (call with `ref`) |
| `signal name(params);` | top-level `parseSignal` or inside a class (`public signal e();`, `Parser.h:2584`) | cannot be declared inside `Append`; signals count as instance members |
| `CanAppend class X { … }` | marks the class extensible; may carry `friend` grants | `Parser.h:182` |
| `Append class X { … }` | adds methods to `X` from another file/module | no new fields, no signals; `self` means the append context; `_appendMethods` merged across modules |
| `modify T f(…)` / `@attr modify …` | `modify` before a declaration | only affects codegen/typing; not used in Lib |
| `interface X { … }` | `parseClass(isInterface=true)` | method bodies optional; checked for implementation |
| `enum E { … }` | `parseEnum` | members enter `_knownEnumMembers` and can be used unqualified |

### 5.3 `extern` blocks

Two forms, both bodyless (`Parser.h:2182`):

```vox
extern { bool vox_file_exists(string path); ... }        // block
extern string vox_exe_path();                            // single
```

Everything declared there is C++-implemented and must be provided by an included header/`.cpp`.
For the LSP they are simply module-level functions with no body: signature is known, no local
symbols, "go to definition" should jump to the `extern` line, not into C++.

### 5.4 Vendor-backed modules and the generated `voxWindowFor.h`

Vendor `vox.json` is trivial metadata used by the build, not by the language:

```json
{ "link": ["freetype", "png16", "z"] }        // Lib/Code/vendor/freetype/vox.json
```

`vendor/` contains **no `.v` files at all** (only headers/import libs for ffmpeg, freetype, lua,
miniz, SDL3, `stb_image.h`, `stb_truetype.h`). Nothing there should ever be indexed.

Backing implementation per module:

| Module | Backing file | Size | Vox-level surface |
|---|---|---|---|
| `Code` | `Lib/Code/debugFor.cpp`, `Lib/Code/fileFor.h` | 11.3 KB / 5.4 KB | 33 `extern` decls in `_init_.v` |
| `Code.log` | `Lib/Code/debugFor.cpp` (again) | — | 5 externs in `log.v` |
| `Code.time` | `Lib/Code/voxTimeFor.h` | 1.5 KB | 10 externs |
| `Code.path`, `Code.pathlib` | `<dir>/voxPathFor.h` | 290 B | 1 extern (`vox_path_separator`) |
| `Code.system` | `Lib/Code/system/voxSystemFor.h` | 23.3 KB | 70 externs |
| `Code.urllib` | `Lib/Code/urllib/urllibFor.h` | 26.1 KB | 20 externs |
| `Code.window` | `Lib/Code/window/voxWindowFor.h` | 136.1 KB / 3,356 lines | 102 externs in `window/_init_.v` |
| `Code.window.audio` | same header | — | 11 externs |
| `Code.window.turtle` | same header | — | 3 externs |
| `Code.window.ui` | same header | — | 6 externs |
| `Code.lua` | `Lib/Code/lua/luaFor.cpp` | 24.1 KB | 44 externs |
| `Code.ziplib` | `Lib/Code/ziplib/ziplibFor.cpp` | 15.4 KB | 13 externs |
| `Code.cryptolib` | `Lib/Code/cryptolib/cryptolibFor.cpp` | 3.3 KB | 2 externs |
| `math, json, yaml, xml, toml, ini, csv, re, random, encoding, hash, dynamic, thread, timer, asyncio, argparse, edit, window.screen` | — | — | pure Vox |

**Yes, Vox-level declarations exist.** The 136 KB `voxWindowFor.h` is a *generated implementation*
header; every function the LSP should offer is already declared as an `extern` in the `.v` files
and then wrapped by `window/_init_.v` (`Window`, `Image`, `SVG`, `Video`, `Draw`, `Clock`,
`Font`, `Joystick`, `Color`, ~90 constants), `window/ui.v` (12 widget classes), `window/audio.v`
(`Music`, `Sound`), `window/turtle.v` (`Pen`, `PenSegment`) and `window/screen.v`
(`Screen`, `ScreenGroup`). A handful of `extern`s are not exposed through any wrapper
(`vox_window_system_init`, `vox_*_destroy`, `vox_get_clipboard`, keyboard/mouse queries, text
buffer helpers…) — they are still callable as `window.vox_key_down(...)` after `using Code.window;`.

Anomalies in the backing tree:

1. **Duplicate `voxWindowFor.h`**: `Lib/Code/voxWindowFor.h` (24,908 B) is a stale partial copy;
   the real one is `Lib/Code/window/voxWindowFor.h` (136,142 B). Because `baseDir` wins,
   `using voxWindowFor;` inside `window/*.v` gets the big file. Do not index either.
2. **Orphan `timeFor.h`** declares `namespace random { vox_time_now() … }` but nothing imports it
   (`random.v` uses `Code.time` instead).
3. **`pathlib` is a copy of `path`** — same 632 lines, same `class Path`, only the module doc line
   differs. Both load `voxPathFor.h`; the two namespaces are unrelated at C++ level, so the same
   `Path` class exists twice.
4. `using debugFor;` resolves to a **`.cpp`**, not a header — the extension fallback order matters.

### 5.5 Parser traps worth encoding

* `using` is a statement, allowed anywhere, and its argument is `dotted.name` or `dotted.name.*`.
* `using Code;` is the *only* mandatory statement. Missing it is a compile error at the first
  non-comment line.
* Strings: `"…"`, `'…'`, raw/verbatim `@"…"`, interpolated `$"…"`, `$@"…"`, `@"…"` and `@$"…"`
  (lexer.h:437-451). `@` is also the attribute token, so `@reactive` vs `@"text"` must be
  disambiguated by the next character.
* Comments: `//`, `/* … */`, and `/- … -/`; the last one nests by convention as a doc block but
  the lexer treats it as a plain block comment.
* Generic types: `List<T>`, `Dict<K,V>`, `FinalList<T>`, `FinalDict<K,V>`, `Reactive<T>`,
  `Task<T>`, `tuple[int, …]`, function types `T(P1, P2)`.
* Parameter markers: `/` (positional-only), bare `*` (keyword-only), `*T` (variadic), `&`/`ref`,
  `const`, `T?`.
* Constraint syntax on parameters: `-> edit.Range[-10, 10]`, chained with `&`.
* Class member without modifier = `public`.

---

## 6. Recommendations for the LSP

### 6.1 What to index

| Bucket | Files | Size | Parse? |
|---|---|---|---|
| Stdlib Vox modules | 32 `.v` under `Lib/Code` (exclude `vendor/`) | 660 KB / 19k lines | **yes, always** |
| Backing C++ | 13 headers/sources listed in 5.4 | ~270 KB | no — only record the mapping module → backing file |
| `vendor/` | 467 files | 11 MB | **never** |
| User workspace | `**/*.v`, `**/*.voxs` | small | yes, lazily |

Parsing all 32 files with a hand-written scanner is a few tens of milliseconds; there is no need
for a Rust/WASM parser.

### 6.2 Index shape

```
Module {
  id: "Code.window.ui", namespace: "vox_mod_Code_window_ui",
  aliases: ["ui", "window.ui"], file: ".../window/ui.v",
  isFlat: bool,                 // one of the importers used .*
  cppBacking: ["voxWindowFor.h"],
  decls: [SymbolRef]
}
Symbol {
  kind: class|struct|interface|enum|fn|const|var|extern|signal,
  module, namespace, name, ownerClass?,
  access: public|private|protected, isStatic, isAbstract, isConstMethod,
  returnType, params[],          // same markers as source
  bases[], doc: { summary, args[], returns[], raises[], raw, lang },
  file, range, selectionRange
}
```

Reconstruct signatures from the AST rather than the raw text — parameter markers (`*`, `/`, `ref`,
`-> constraint`) are easy to keep if you store them as flags while parsing and re-render for hover.

### 6.3 Resolution service

Implement the compiler's algorithm literally:

1. `searchRoots = [dir(openFile), ...config.extraIncludeDirs, ...VOX_PATH, compilerRoot,
   compilerRoot/Lib, cwd]`, de-duplicated, order preserved.
2. `resolve(moduleName)` → try `<base>/<moduleName with . → />` + `.v`, `.voxs`, `.h`, `.hpp`,
   `.c`, `.cpp`; else `<path>/_init_.v`, `_init_.voxs`, `<shortName>.v`, `<shortName>.voxs`.
3. Insert the namespace into the "visited" set **before** recursing (cycle-safe).
4. Cache `moduleName + baseDir → resolved path` per workspace session; invalidate on
   `didChangeWatchedFiles` for `.v`, `.voxs`, `_init_.v` and on config change.

The LSP needs to know the compiler root (`D:\VoxCompiler_2.1.0`) to reproduce roots 4–5. Expose it
as a setting (default: derive from `vox.exe` on `PATH`, else ask). Also expose `VOX_PATH` handling.

### 6.4 Completion / hover behaviour

| Context | Offer |
|---|---|
| after `using ` | module ids discovered from the roots (`Code`, `Code.math`, `Code.window`, …) + workspace modules; append `.*` option |
| after `math.` | members of `vox_mod_Code_math` only (classes, fns, consts) |
| after `window.ui.` | members of `vox_mod_Code_window_ui` |
| after `Code.` | **nothing** — this form does not compile; optionally suggest `Code.math` → `math.` |
| bare identifier | declarations of `.*`-imported modules + `Code`'s flat symbols + workspace globals |
| after `<expr>.` | class members of the inferred type, including synthesised `vox_type_name`/`vox_is_type`/`toString`, `_init_` shown as constructor |
| hover on alias | the module doc block + `Loaded from <file>` + "flat import" badge |
| hover on declaration | signature rebuilt from AST + doc summary, `Args:`/`Returns:`/`Raises:` sections |

Diagnostics you can cheaply add: unresolved `using` (with the exact compiler message), missing
`using Code;`, duplicate top-level declaration, unknown member, private-field access, and
`Code.X.Y` usage (always an error).

### 6.5 Caching

* One JSON file next to the extension cache: `{ version, compilerRoot, generatedAt, modules[],
  symbols[] }`. At ~2,000 declarations with docs this is roughly **300–600 KB**; gzip it and it is
  well under 100 KB.
* Key per file: `sha1(path + size + mtimeMs + contentHash)`; stdlib files are immutable for a
  given compiler version, so hash the **compiler version** once and trust it — re-index only user
  files on change.
* Keep a separate module-resolution cache (`moduleName@baseDir → path`) because it depends on the
  search-root list, not on file contents.
* In-memory: `Map<moduleId, Module>` + `Map<namespace, Map<name, Symbol[]>>` (overloads) +
  `Map<class, ClassInfo>` for member lookup. Lookup by alias is a second map; keep both so
  `math.PI` and flat `PI` are O(1).
* Incremental: on `didChange`, re-parse the one file, diff its symbol set, and only invalidate
  modules whose `using` graph includes it (rare — user modules mostly import, not re-export).

---

## Appendix A — file table

| File | Bytes | Lines | Module id | Backing |
|---|---|---|---|---|
| `_init_.v` | 21,466 | 763 | `Code` | `debugFor.cpp`, `fileFor.h` |
| `argparse.v` | 50,967 | 1,518 | `Code.argparse` | extern only |
| `asyncio.v` | 1,428 | 53 | `Code.asyncio` | extern only |
| `csv.v` | 11,228 | 416 | `Code.csv` | pure |
| `cryptolib/_init_.v` | 1,691 | 65 | `Code.cryptolib` | `cryptolibFor.cpp` |
| `dynamic.v` | 20,618 | 695 | `Code.dynamic` | pure |
| `edit.v` | 7,564 | 235 | `Code.edit` | pure |
| `encoding.v` | 11,234 | 403 | `Code.encoding` | pure |
| `hash.v` | 6,556 | 239 | `Code.hash` | pure |
| `ini.v` | 13,994 | 504 | `Code.ini` | pure |
| `json.v` | 29,007 | 967 | `Code.json` | pure |
| `log.v` | 11,897 | 426 | `Code.log` | `debugFor.cpp` |
| `lua/_init_.v` | 14,900 | 337 | `Code.lua` | `luaFor.cpp` |
| `math.v` | 32,936 | 1,235 | `Code.math` | pure |
| `path/_init_.v` | 14,827 | 632 | `Code.path` | `voxPathFor.h` |
| `pathlib/_init_.v` | 14,836 | 632 | `Code.pathlib` | `voxPathFor.h` |
| `random.v` | 3,034 | 106 | `Code.random` | pure |
| `re.v` | 48,480 | 1,383 | `Code.re` | pure |
| `system/_init_.v` | 29,998 | 1,462 | `Code.system` | `voxSystemFor.h` |
| `thread.v` | 3,708 | 144 | `Code.thread` | extern only |
| `time.v` | 3,694 | 138 | `Code.time` | `voxTimeFor.h` |
| `timer.v` | 1,675 | 66 | `Code.timer` | pure |
| `toml.v` | 29,756 | 866 | `Code.toml` | pure |
| `urllib/_init_.v` | 25,064 | 963 | `Code.urllib` | `urllibFor.h` |
| `window/_init_.v` | 58,383 | 1,812 | `Code.window` | `voxWindowFor.h` |
| `window/audio.v` | 4,659 | 171 | `Code.window.audio` | `voxWindowFor.h` |
| `window/screen.v` | 4,472 | 141 | `Code.window.screen` | pure |
| `window/turtle.v` | 8,506 | 262 | `Code.window.turtle` | `voxWindowFor.h` |
| `window/ui.v` | 108,328 | 3,196 | `Code.window.ui` | `voxWindowFor.h` |
| `xml.v` | 26,041 | 839 | `Code.xml` | pure |
| `yaml.v` | 30,032 | 931 | `Code.yaml` | pure |
| `ziplib/_init_.v` | 9,589 | 362 | `Code.ziplib` | `ziplibFor.cpp` |

## Appendix B — how the empirical claims were checked

* Search roots and parser wiring: `vox.cpp:819-870`, `Parser.h:24-40`.
* Lookup/import algorithm: `Parser.h:1356-1416`, `1591-1666`, `1811-1990`.
* Codegen of namespaces/includes: `AstNodes.h:1491-1500`, `2493-2582`.
* Qualified-access matrix: compiled and ran scratch programs in `%TEMP%` with
  `D:\VoxCompiler_2.1.0\vox.exe` (`math.PI` → `3.141593`, `Code.math.PI` → `NameException`,
  bare `PI` → `NameException`, `PI` after `.*` → `3.141593`, `screen.Screen` after
  `using Code.window;` → compiles and links, user `helper.add(2,3)` → `5`). The `window` case
  exited with `0xC0000135` only because `SDL3.dll` is not next to the generated `.exe` — codegen
  had already succeeded.
* Doc-marker counts: regex over all 32 files (table in §4.3).
* Declaration inventory: brace-depth scanner over all 32 files; 2,025 rows, rendered in §3.
