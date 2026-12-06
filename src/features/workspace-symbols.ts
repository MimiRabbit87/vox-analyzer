import { Location, SymbolInformation, SymbolKind } from "vscode-languageserver";
import { DeclInfo, DeclKind, FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { toRange } from "../analysis/diagnostics";

function symbolKind(kind: DeclKind): SymbolKind {
    switch (kind) {
        case "class":
            return SymbolKind.Class;
        case "struct":
            return SymbolKind.Struct;
        case "interface":
            return SymbolKind.Interface;
        case "enum":
            return SymbolKind.Enum;
        case "enumMember":
            return SymbolKind.EnumMember;
        case "function":
            return SymbolKind.Function;
        case "constructor":
            return SymbolKind.Constructor;
        case "method":
            return SymbolKind.Method;
        case "field":
            return SymbolKind.Field;
        case "variable":
            return SymbolKind.Variable;
        case "signal":
            return SymbolKind.Event;
        case "namespace":
            return SymbolKind.Namespace;
        default:
            return SymbolKind.Object;
    }
}

function toSymbol(file: FileDeclarations, decl: DeclInfo, container?: string): SymbolInformation {
    const location: Location = {
        uri: decl.uri,
        range: toRange(file.index, decl.nameStart, decl.nameEnd),
    };
    return {
        name: decl.name,
        kind: symbolKind(decl.kind),
        location,
        containerName: container,
    };
}

/** Project-wide symbol search (`project symbols` in Zed, Ctrl+T in Neovim). */
export function workspaceSymbols(
    project: ProjectIndex,
    query: string,
    limit = 500,
): SymbolInformation[] {
    const needle = query.trim().toLowerCase();
    const results: SymbolInformation[] = [];
    const seen = new Set<string>();
    const matches = (name: string, container?: string): boolean =>
        needle.length === 0 ||
        name.toLowerCase().includes(needle) ||
        (container?.toLowerCase().includes(needle) ?? false);
    const add = (file: FileDeclarations, decl: DeclInfo, container?: string): boolean => {
        const key = `${decl.uri}#${decl.nameStart}`;
        if (seen.has(key)) return false;
        seen.add(key);
        results.push(toSymbol(file, decl, container));
        return true;
    };

    for (const file of project.workspaceFiles()) {
        for (const declarations of file.topLevel.values()) {
            for (const decl of declarations) {
                if (!matches(decl.name)) continue;
                add(file, decl);
                if (results.length >= limit) return results;
            }
        }
        for (const classInfo of file.classes.values()) {
            if (matches(classInfo.name)) {
                add(file, classInfo.decl, "class");
                if (results.length >= limit) return results;
            }
            for (const members of classInfo.members.values()) {
                for (const member of members) {
                    if (!matches(member.name, classInfo.name)) continue;
                    add(file, member, classInfo.name);
                    if (results.length >= limit) return results;
                }
            }
        }
        for (const enumInfo of file.enums.values()) {
            if (matches(enumInfo.decl.name)) {
                add(file, enumInfo.decl, "enum");
                if (results.length >= limit) return results;
            }
            for (const member of enumInfo.members.values()) {
                if (!matches(member.name, enumInfo.decl.name)) continue;
                add(file, member, enumInfo.decl.name);
                if (results.length >= limit) return results;
            }
        }
    }

    return results;
}
