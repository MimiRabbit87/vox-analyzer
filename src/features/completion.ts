import {
    CompletionItem,
    CompletionItemKind,
    InsertTextFormat,
    MarkupKind,
    Range,
} from "vscode-languageserver";
import { builtinContainerName, builtinMethodsFor } from "../analysis/builtin-members";
import { DeclInfo, FileDeclarations, compareDeclKind } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import {
    allMembers,
    enclosingClass,
    localsInScope,
    membersForType,
    nodeAt,
    resolverFor,
    signatureOf,
    typeBeforeOffset,
} from "../analysis/resolve";
import type { AstNode } from "../parser/ast";

const KEYWORD_ITEMS: [string, string][] = [
    ["using", "import a module"],
    ["from", "import selected names"],
    ["delete", "delete an object"],
    ["async", "declare an async function"],
    ["await", "await an async result"],
    ["tuple", "fixed-size tuple type"],
    ["class", "declare a class"],
    ["struct", "declare a struct"],
    ["interface", "declare an interface"],
    ["enum", "declare an enum"],
    ["namespace", "declare a namespace"],
    ["extern", "declare C++ bindings"],
    ["signal", "declare a signal"],
    ["template", "declare template parameters"],
    ["typename", "template type parameter"],
    ["friend", "grant member access"],
    ["modify", "modify declaration"],
    ["ref", "pass or store by reference"],
    ["weak", "weak reference"],
    ["CanAppend", "declare an append-capable class"],
    ["Append", "declare an Append class"],
    ["const", "constant declaration"],
    ["public", "access modifier"],
    ["private", "access modifier"],
    ["protected", "access modifier"],
    ["static", "static member"],
    ["abstract", "abstract member"],
    ["override", "override member"],
    ["new", "create an instance"],
    ["self", "current instance"],
    ["super", "base class"],
    ["other", "other instance (Append)"],
    ["if", "conditional"],
    ["else", "else branch"],
    ["for", "loop"],
    ["foreach", "iterate"],
    ["while", "loop"],
    ["do", "do-while loop"],
    ["switch", "multi-way branch"],
    ["case", "switch case"],
    ["default", "default branch"],
    ["when", "switch guard / type test"],
    ["try", "exception handling"],
    ["catch", "catch clause"],
    ["finally", "finally clause"],
    ["raise", "raise an exception"],
    ["return", "return from a function"],
    ["break", "break a loop"],
    ["continue", "continue a loop"],
    ["with", "context block"],
    ["in", "iteration / membership"],
    ["is", "type test"],
    ["typeof", "type name"],
    ["true", "boolean literal"],
    ["false", "boolean literal"],
    ["null", "null literal"],
    ["int", "built-in type"],
    ["int8", "built-in type"],
    ["int16", "built-in type"],
    ["int32", "built-in type"],
    ["int64", "built-in type"],
    ["uint8", "built-in type"],
    ["uint16", "built-in type"],
    ["uint32", "built-in type"],
    ["uint64", "built-in type"],
    ["byte", "built-in type"],
    ["float", "built-in type"],
    ["double", "built-in type"],
    ["string", "built-in type"],
    ["bool", "built-in type"],
    ["char", "built-in type"],
    ["void", "built-in type"],
    ["any", "dynamic value"],
    ["List", "built-in container"],
    ["Dict", "built-in container"],
    ["FinalList", "built-in container"],
    ["FinalDict", "built-in container"],
    ["tuple", "fixed-size heterogeneous container"],
];

/** Class magic methods recognised by the Vox 2.4.1 compiler. */
const MAGIC_METHODS: { name: string; detail: string; isConstructor?: boolean }[] = [
    { name: "_init_", detail: "magic method: constructor — self _init_(...)", isConstructor: true },
    { name: "_new_", detail: "magic method: conversion constructor — 1 parameter", isConstructor: true },
    { name: "_del_", detail: "magic method: destructor — void _del_()" },
    { name: "_startWith_", detail: "magic method: with-block entry — void _startWith_()" },
    { name: "_endWith_", detail: "magic method: with-block exit — void _endWith_()" },
    { name: "_string_", detail: "magic method: string _string_()" },
    { name: "_bool_", detail: "magic method: bool _bool_()" },
    { name: "_int_", detail: "magic method: int _int_()" },
    { name: "_char_", detail: "magic method: char _char_()" },
    { name: "_float_", detail: "magic method: float _float_()" },
    { name: "_double_", detail: "magic method: double _double_()" },
    { name: "_hash_", detail: "magic method: int64 _hash_()" },
    { name: "_list_", detail: "magic method: List<T> _list_()" },
    { name: "_finalList_", detail: "magic method: FinalList<T> _finalList_()" },
    { name: "_dict_", detail: "magic method: Dict<K, V> _dict_()" },
    { name: "_finalDict_", detail: "magic method: FinalDict<K, V> _finalDict_()" },
    { name: "_index_", detail: "magic method: index operator — T _index_(int index)" },
    { name: "_call_", detail: "magic method: call operator — R _call_(...)" },
    { name: "_neg_", detail: "magic method: unary minus — ClassName _neg_()" },
    { name: "_not_", detail: "magic method: logical not — R _not_()" },
    { name: "_eq_", detail: "magic method: bool _eq_(ClassName other)" },
    { name: "_ne_", detail: "magic method: bool _ne_(ClassName other)" },
    { name: "_lt_", detail: "magic method: bool _lt_(ClassName other)" },
    { name: "_le_", detail: "magic method: bool _le_(ClassName other)" },
    { name: "_gt_", detail: "magic method: bool _gt_(ClassName other)" },
    { name: "_ge_", detail: "magic method: bool _ge_(ClassName other)" },
    { name: "_add_", detail: "magic method: operator + — ClassName _add_(ClassName other)" },
    { name: "_sub_", detail: "magic method: operator - — ClassName _sub_(ClassName other)" },
    { name: "_mul_", detail: "magic method: operator * — ClassName _mul_(ClassName other)" },
    { name: "_div_", detail: "magic method: operator / — ClassName _div_(ClassName other)" },
    { name: "_mod_", detail: "magic method: operator % — ClassName _mod_(ClassName other)" },
    { name: "_begin_", detail: "magic method: iterator start — Iterator _begin_()" },
    { name: "_done_", detail: "magic method: iterator end test — bool _done_()" },
    { name: "_next_", detail: "magic method: advance iterator — void _next_()" },
    { name: "_current_", detail: "magic method: current element — T _current_()" },
];

/** Completion items for the methods of a built-in container type. */
function builtinMemberCompletions(typeName: string | undefined): CompletionItem[] {
    const container = builtinContainerName(typeName);
    if (!container) return [];
    return builtinMethodsFor(typeName).map((method) => ({
        label: method.name,
        kind: CompletionItemKind.Method,
        detail: `${container} method: ${method.detail}`,
        sortText: `1${method.name}`,
    }));
}

function kindOf(decl: DeclInfo): CompletionItemKind {
    switch (decl.kind) {
        case "class":
            return CompletionItemKind.Class;
        case "struct":
            return CompletionItemKind.Struct;
        case "interface":
            return CompletionItemKind.Interface;
        case "enum":
            return CompletionItemKind.Enum;
        case "enumMember":
            return CompletionItemKind.EnumMember;
        case "function":
            return CompletionItemKind.Function;
        case "method":
            return CompletionItemKind.Method;
        case "constructor":
            return CompletionItemKind.Constructor;
        case "field":
            return CompletionItemKind.Field;
        case "variable":
            return CompletionItemKind.Variable;
        case "param":
            return CompletionItemKind.Variable;
        case "signal":
            return CompletionItemKind.Event;
        case "namespace":
            return CompletionItemKind.Module;
        default:
            return CompletionItemKind.Text;
    }
}

function itemForDecl(decl: DeclInfo, sortPrefix: string): CompletionItem {
    return {
        label: decl.name,
        kind: kindOf(decl),
        detail: decl.detail,
        sortText: `${sortPrefix}${decl.name}`,
        documentation: decl.doc
            ? { kind: MarkupKind.Markdown, value: decl.doc }
            : undefined,
        data: decl.nameStart,
    };
}

/**
 * True when `offset` is inside a comment: after its opening delimiter and
 * before its closing delimiter. The end of a line comment is still comment
 * text, and an unterminated block comment runs to the end of the file.
 */
function insideComment(file: FileDeclarations, offset: number): boolean {
    for (const comment of file.comments) {
        if (comment.start >= offset) break;
        if (comment.style === "line") {
            if (offset <= comment.end) return true;
            continue;
        }
        if (offset < comment.end) return true;
        if (
            offset === comment.end &&
            !comment.text.endsWith("*/") &&
            !comment.text.endsWith("-/")
        ) {
            return true;
        }
    }
    return false;
}

/** Extend an identifier prefix to the whole word, so a completion replaces it. */
function wordEnd(text: string, offset: number, pattern: RegExp): number {
    let end = offset;
    while (end < text.length && pattern.test(text[end])) end++;
    return end;
}

/**
 * Attach an explicit replacement range to every item. Without `textEdit`, a
 * client may insert the label at the cursor even when the word is already
 * typed, turning `class` into `classclass`.
 */
const KEYWORDS_WITHOUT_TRAILING_SPACE = new Set([
    "List",
    "Dict",
    "FinalList",
    "FinalDict",
    "tuple",
    "int",
    "int8",
    "int16",
    "int32",
    "int64",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "byte",
    "float",
    "double",
    "string",
    "bool",
    "char",
    "void",
    "any",
    "self",
    "super",
    "other",
    "true",
    "false",
    "null",
    "typeof",
]);

function withTextEdits(
    items: CompletionItem[],
    file: FileDeclarations,
    start: number,
    end: number,
    snippets = false,
): CompletionItem[] {
    const range = Range.create(file.index.positionAt(start), file.index.positionAt(end));
    const hasExistingCall = /^[ \t]*\(/.test(file.text.slice(end));
    return items.map((item) => {
        let newText = item.label;
        let insertTextFormat: InsertTextFormat | undefined;
        if (item.kind === CompletionItemKind.Keyword) {
            if (!KEYWORDS_WITHOUT_TRAILING_SPACE.has(item.label)) newText += " ";
        } else if (
            item.kind === CompletionItemKind.Function ||
            item.kind === CompletionItemKind.Method ||
            item.kind === CompletionItemKind.Constructor
        ) {
            if (hasExistingCall) {
                newText = item.label;
            } else if (snippets) {
                newText = `${item.label}($0)`;
                insertTextFormat = InsertTextFormat.Snippet;
            } else {
                newText = `${item.label}()`;
            }
        }
        return {
            ...item,
            textEdit: { range, newText },
            ...(insertTextFormat ? { insertTextFormat } : {}),
        };
    });
}

/** Template parameters visible from `node`, including those of enclosing declarations. */
function typeParametersInScope(node: AstNode | undefined): string[] {
    const names: string[] = [];
    for (let current = node; current; current = current.parent) {
        const params = (current as AstNode & { typeParams?: string[] }).typeParams;
        if (!params) continue;
        for (const name of params) {
            if (!names.includes(name)) names.push(name);
        }
    }
    return names;
}

/**
 * Completion at `offset`:
 *  - after `using `  -> module ids
 *  - after `x.`      -> members of the inferred type / module
 *  - otherwise       -> locals, parameters, members, module-level declarations, keywords
 */
export function completionAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
    options: { snippets?: boolean } = {},
): CompletionItem[] {
    const position = file.index.positionAt(offset);
    if (insideComment(file, offset)) return [];
    const line = file.index.lineText(position.line);
    const prefix = line.slice(0, position.character);

    const using = /^\s*using\s+([\w.]*)$/.exec(prefix);
    if (using) {
        const lineStart = file.index.lineStarts[position.line];
        const start = lineStart + prefix.length - using[1].length;
        return withTextEdits(
            moduleCompletions(project),
            file,
            start,
            wordEnd(file.text, offset, /[\w.]/),
            options.snippets,
        );
    }

    // Find the identifier prefix being typed, even when it follows a dot:
    // `self.hp`, `math.sq` and `p.` all end in a member-completion position.
    let wordStart = prefix.length;
    while (wordStart > 0 && /[A-Za-z0-9_]/.test(prefix[wordStart - 1])) wordStart--;
    const beforeWord = prefix.slice(0, wordStart).replace(/[ \t]+$/, "");
    if (beforeWord.endsWith(".")) {
        const dotOffset =
            file.index.lineStarts[position.line] + beforeWord.length - 1;
        const ctx = resolverFor(project, file);
        const base = typeBeforeOffset(ctx, dotOffset);
        const members = membersForType(ctx, base);
        const items =
            members.length > 0
                ? dedupe(members.map((m) => itemForDecl(m, "0")))
                : dedupe(builtinMemberCompletions(base?.typeName));
        if (items.length > 0) {
            const lineStart = file.index.lineStarts[position.line];
            return withTextEdits(
                items,
                file,
                lineStart + wordStart,
                wordEnd(file.text, offset, /[A-Za-z0-9_]/),
                options.snippets,
            );
        }
        return [];
    }

    const lineStart = file.index.lineStarts[position.line];
    return withTextEdits(
        bareCompletions(project, file, offset),
        file,
        lineStart + wordStart,
        wordEnd(file.text, offset, /[A-Za-z0-9_]/),
        options.snippets,
    );
}

function moduleCompletions(project: ProjectIndex): CompletionItem[] {
    const ids = new Set<string>([...project.stdlibModuleIds(), ...project.resolver.discoverModules(400)]);
    const items: CompletionItem[] = [];
    for (const id of [...ids].sort()) {
        items.push({
            label: id,
            kind: CompletionItemKind.Module,
            detail: "module",
            sortText: `0${id}`,
        });
        items.push({
            label: `${id}.*`,
            kind: CompletionItemKind.Module,
            detail: "flat import",
            sortText: `1${id}`,
        });
    }
    return items;
}

function bareCompletions(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): CompletionItem[] {
    const ctx = resolverFor(project, file);
    const items: CompletionItem[] = [];
    const node = nodeAt(file, offset);

    // 1. locals and parameters
    for (const local of localsInScope(file, node, offset)) {
        items.push(itemForDecl(local, "0"));
    }

    // Template type parameters (`T`, `Compare`, ...) act as types in the
    // declaration, including multi-character names.
    for (const typeParam of typeParametersInScope(node)) {
        items.push({
            label: typeParam,
            kind: CompletionItemKind.TypeParameter,
            detail: "template type parameter",
            sortText: `0${typeParam}`,
        });
    }

    // 2. members of the enclosing class
    const classInfo = enclosingClass(file, node);
    if (classInfo) {
        for (const member of allMembers(ctx, classInfo)) items.push(itemForDecl(member, "1"));

        // At class-member level, offer magic-method declarations that the class
        // has not declared yet. Inside a method body they would be misplaced.
        let memberLevel = false;
        for (let current = node; current; current = current.parent) {
            if (current.kind === "block") break;
            if (current.kind === "class") {
                memberLevel = true;
                break;
            }
        }
        if (memberLevel) {
            for (const magic of MAGIC_METHODS) {
                if ((classInfo.members.get(magic.name)?.length ?? 0) > 0) continue;
                items.push({
                    label: magic.name,
                    kind: magic.isConstructor
                        ? CompletionItemKind.Constructor
                        : CompletionItemKind.Method,
                    detail: magic.detail,
                    sortText: `1${magic.name}`,
                });
            }
        }
    }

    // 3. this file's declarations
    for (const declarations of file.topLevel.values()) {
        for (const decl of declarations) items.push(itemForDecl(decl, "2"));
    }

    // 4. flat imports (e.g. `using Code;`)
    for (const module of ctx.imports.flatModules) {
        if (!module.file) continue;
        for (const declarations of module.file.topLevel.values()) {
            for (const decl of declarations) items.push(itemForDecl(decl, "3"));
        }
        for (const enumInfo of module.file.enums.values()) {
            items.push(itemForDecl(enumInfo.decl, "3"));
        }
    }

    // 5. module aliases
    for (const [alias, module] of ctx.imports.aliasModules) {
        items.push({
            label: alias,
            kind: CompletionItemKind.Module,
            detail: `module ${module.id}`,
            sortText: `4${alias}`,
        });
    }

    // 6. keywords and built-in types
    for (const [keyword, detail] of KEYWORD_ITEMS) {
        items.push({
            label: keyword,
            kind: CompletionItemKind.Keyword,
            detail,
            sortText: `5${keyword}`,
        });
    }

    const deduped = dedupe(items);
    deduped.sort((a, b) => (a.sortText ?? "").localeCompare(b.sortText ?? ""));
    return deduped.slice(0, 1000);
}

function dedupe(items: CompletionItem[]): CompletionItem[] {
    const seen = new Set<string>();
    const result: CompletionItem[] = [];
    for (const item of items) {
        const key = `${item.label}|${item.kind}|${item.detail ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(item);
    }
    return result;
}

export { compareDeclKind, signatureOf };
