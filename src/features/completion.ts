import {
    CompletionItem,
    CompletionItemKind,
    MarkupKind,
} from "vscode-languageserver";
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
 * Completion at `offset`:
 *  - after `using `  -> module ids
 *  - after `x.`      -> members of the inferred type / module
 *  - otherwise       -> locals, parameters, members, module-level declarations, keywords
 */
export function completionAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): CompletionItem[] {
    const position = file.index.positionAt(offset);
    const line = file.index.lineText(position.line);
    const prefix = line.slice(0, position.character);

    if (/^\s*using\s+[\w.]*$/.test(prefix)) {
        return moduleCompletions(project);
    }

    let index = prefix.length - 1;
    while (index >= 0 && (prefix[index] === " " || prefix[index] === "\t")) index--;
    if (index >= 0 && prefix[index] === ".") {
        const dotOffset = file.index.lineStarts[position.line] + index;
        const ctx = resolverFor(project, file);
        const base = typeBeforeOffset(ctx, dotOffset);
        const members = membersForType(ctx, base);
        if (members.length > 0) return dedupe(members.map((m) => itemForDecl(m, "0")));
        return [];
    }

    return bareCompletions(project, file, offset);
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

    // 1. locals and parameters
    for (const local of localsInScope(file, nodeAt(file, offset), offset)) {
        items.push(itemForDecl(local, "0"));
    }

    // 2. members of the enclosing class
    const classInfo = enclosingClass(file, nodeAt(file, offset));
    if (classInfo) {
        for (const member of allMembers(ctx, classInfo)) items.push(itemForDecl(member, "1"));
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
