import { CodeAction, CodeActionKind, Diagnostic, Range, TextEdit } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ModuleInfo, ProjectIndex } from "../index/project";
import { UsingDecl } from "../parser/ast";
import { SwitchCase } from "../parser/ast";
import { semanticDiagnostics } from "../analysis/checker";
import {
    allMembers,
    enclosingClass,
    localsInScope,
    memberAccessForToken,
    membersForType,
    nodeAt,
    resolverFor,
    tokenAt,
    typeOfExpression,
} from "../analysis/resolve";
import { toRange } from "../analysis/diagnostics";

/** Built-in type names, offered as suggestions for misspelled types. */
const BUILTIN_TYPE_NAMES = [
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
    "List",
    "Dict",
    "FinalList",
    "FinalDict",
    "tuple",
];

function overlaps(a: Range, b: Range): boolean {    if (a.end.line < b.start.line || b.end.line < a.start.line) return false;
    if (a.end.line === b.start.line && a.end.character < b.start.character) return false;
    if (b.end.line === a.start.line && b.end.character < a.start.character) return false;
    return true;
}

function distance(a: string, b: string): number {
    const rows = a.length + 1;
    const cols = b.length + 1;
    let previous = Array.from({ length: cols }, (_, index) => index);
    for (let i = 1; i < rows; i++) {
        const current = [i];
        for (let j = 1; j < cols; j++) {
            current[j] = Math.min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        previous = current;
    }
    return previous[cols - 1];
}

function closest(name: string, candidates: Iterable<string>): string | undefined {
    let best: string | undefined;
    let bestDistance = Number.MAX_SAFE_INTEGER;
    const threshold = name.length < 3 ? 1 : name.length <= 6 ? 2 : 3;
    for (const candidate of candidates) {
        if (candidate === name || candidate.length === 0) continue;
        const score = distance(name.toLowerCase(), candidate.toLowerCase());
        if (score < bestDistance && score <= threshold) {
            best = candidate;
            bestDistance = score;
        }
    }
    return best;
}

function visibleNames(file: FileDeclarations, offset: number): Set<string> {
    const names = new Set<string>();
    for (const local of localsInScope(file, nodeAt(file, offset), offset)) names.add(local.name);
    for (const name of file.topLevel.keys()) names.add(name);
    for (const name of file.classes.keys()) names.add(name);
    for (const name of file.enums.keys()) names.add(name);
    return names;
}

function nameCandidates(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): Set<string> {
    const names = visibleNames(file, offset);
    const ctx = resolverFor(project, file);
    const classInfo = enclosingClass(file, nodeAt(file, offset));
    if (classInfo) {
        for (const member of allMembers(ctx, classInfo)) names.add(member.name);
    }
    for (const module of ctx.imports.flatModules) {
        if (!module.file) continue;
        for (const name of module.file.topLevel.keys()) names.add(name);
        for (const name of module.file.classes.keys()) names.add(name);
        for (const name of module.file.enums.keys()) names.add(name);
    }
    for (const alias of ctx.imports.aliasModules.keys()) names.add(alias);
    return names;
}

/** Type names visible at `offset`: local classes/enums, imports and aliases. */
function typeCandidates(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): Set<string> {
    const names = new Set<string>(BUILTIN_TYPE_NAMES);
    for (const name of file.classes.keys()) names.add(name);
    for (const name of file.enums.keys()) names.add(name);
    const ctx = resolverFor(project, file);
    for (const module of ctx.imports.flatModules) {
        if (!module.file) continue;
        for (const name of module.file.classes.keys()) names.add(name);
        for (const name of module.file.enums.keys()) names.add(name);
    }
    for (const [alias, module] of ctx.imports.aliasModules) {
        if (!module.file) continue;
        for (const name of module.file.classes.keys()) names.add(`${alias}.${name}`);
        for (const name of module.file.enums.keys()) names.add(`${alias}.${name}`);
    }
    void offset;
    return names;
}

function memberCandidates(    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): Set<string> {
    const names = new Set<string>();
    const token = tokenAt(file, offset);
    if (!token) return names;
    const access = memberAccessForToken(file, token);
    if (!access) return names;
    const ctx = resolverFor(project, file);
    const objectType = typeOfExpression(ctx, access.object, access.start);
    for (const member of membersForType(ctx, objectType)) names.add(member.name);
    if (objectType.module?.file) {
        for (const decls of objectType.module.file.topLevel.values()) {
            for (const decl of decls) names.add(decl.name);
        }
        for (const name of objectType.module.file.classes.keys()) names.add(name);
        for (const name of objectType.module.file.enums.keys()) names.add(name);
    }
    return names;
}

function replacementAction(
    file: FileDeclarations,
    uri: string,
    diagnostic: Diagnostic,
    start: number,
    end: number,
    suggestion: string,
): CodeAction {
    const edit: TextEdit = {
        range: toRange(file.index, start, end),
        newText: suggestion,
    };
    return {
        title: `Change to '${suggestion}'`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: { changes: { [uri]: [edit] } },
        isPreferred: true,
    };
}

/**
 * Deletes an unused `using` declaration.
 *
 * The statement usually owns its line, and then the whole line goes. Two
 * imports can also share one line (`using A; using B;`), in which case only the
 * dead statement is cut out — deleting the line would take a live import with
 * it.
 */
function removeImportAction(
    file: FileDeclarations,
    uri: string,
    diagnostic: Diagnostic,
    label: string,
): CodeAction | undefined {
    const index = file.index;
    const startLine = diagnostic.range.start.line;
    const endLine = diagnostic.range.end.line;
    if (startLine < 0 || startLine >= index.lineCount) return undefined;
    const start = index.offsetAt(startLine, diagnostic.range.start.character);
    const end = Math.max(start, index.offsetAt(endLine, diagnostic.range.end.character));
    const text = file.text;
    const lineStart = index.lineStarts[startLine];
    const nextLineStart = endLine + 1 < index.lineCount ? index.lineStarts[endLine + 1] : text.length;
    const before = text.slice(lineStart, start);
    const after = text.slice(end, nextLineStart);

    let editStart = start;
    let editEnd = end;
    if (/^[ \t]*$/.test(before) && /^[ \t]*\r?\n?$/.test(after)) {
        editStart = lineStart;
        editEnd = nextLineStart;
    } else {
        while (editStart > lineStart && (text[editStart - 1] === " " || text[editStart - 1] === "\t")) {
            editStart--;
        }
        while (editEnd < nextLineStart && (text[editEnd] === " " || text[editEnd] === "\t")) {
            editEnd++;
        }
    }
    return {
        title: `Remove unused import '${label}'`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
            changes: {
                [uri]: [
                    {
                        range: { start: index.positionAt(editStart), end: index.positionAt(editEnd) },
                        newText: "",
                    },
                ],
            },
        },
        isPreferred: true,
    };
}

/** The innermost `switch` case that contains `offset`. */
function switchCaseAt(file: FileDeclarations, offset: number): SwitchCase | undefined {
    let node = nodeAt(file, offset);
    while (node && node.kind !== "case") node = node.parent;
    return node as SwitchCase | undefined;
}

/** Deletes a whole `case` / `default` label together with its body. */
function removeSwitchCaseAction(
    file: FileDeclarations,
    uri: string,
    diagnostic: Diagnostic,
    caseNode: SwitchCase,
    title: string,
): CodeAction {
    const startLine = file.index.positionAt(caseNode.start).line;
    const endLine = file.index.positionAt(caseNode.end).line;
    const lineStart = file.index.offsetAt(startLine, 0);
    const nextLineStart =
        endLine + 1 < file.index.lineCount ? file.index.offsetAt(endLine + 1, 0) : file.text.length;
    const before = file.text.slice(lineStart, caseNode.start);
    const after = file.text.slice(caseNode.end, nextLineStart).replace(/[\r\n]+$/, "");

    let start = lineStart;
    let end = nextLineStart;
    if (before.trim().length > 0 || after.trim().length > 0) {
        // The case shares its line with other code: drop the label and the body
        // but keep the surrounding statements.
        start = caseNode.start;
        end = caseNode.end;
        while (end < file.text.length && (file.text[end] === " " || file.text[end] === "\t")) end++;
    }
    return {
        title,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
            changes: {
                [uri]: [{ range: toRange(file.index, start, end), newText: "" }],
            },
        },
        isPreferred: true,
    };
}

/** Adds a `using` line for a name that is declared in another module. */function importActions(
    project: ProjectIndex,
    file: FileDeclarations,
    uri: string,
    diagnostic: Diagnostic,
    name: string,
): CodeAction[] {
    const actions: CodeAction[] = [];
    for (const moduleId of modulesDeclaring(project, file, name)) {
        const text = importText(moduleId);
        const edit = importInsertion(file, text);
        actions.push({
            title: `Import '${text}'`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: { changes: { [uri]: [edit] } },
        });
        if (actions.length >= 3) break;
    }
    return actions;
}

/** Module ids that export `name`, standard library first, then workspace siblings. */
function modulesDeclaring(project: ProjectIndex, file: FileDeclarations, name: string): string[] {
    const found: string[] = [];
    const exportsName = (module: ModuleInfo | undefined): boolean => {
        const target = module?.file;
        if (!target) return false;
        return (
            target.topLevel.has(name) || target.classes.has(name) || target.enums.has(name)
        );
    };

    const synthetic = (id: string): UsingDecl =>
        ({
            kind: "using",
            path: id.split("."),
            pathTokens: [],
            importAll: false,
            start: 0,
            end: 0,
        }) as UsingDecl;

    for (const id of project.stdlibModuleIds()) {
        if (!exportsName(project.resolveUsing(file, synthetic(id)))) continue;
        found.push(id);
        if (found.length >= 3) return found;
    }

    for (const other of project.workspaceFiles()) {
        if (other.path === file.path) continue;
        if (
            !other.topLevel.has(name) &&
            !other.classes.has(name) &&
            !other.enums.has(name)
        ) {
            continue;
        }
        const id = workspaceModuleId(file.path, other.path);
        if (id && !found.includes(id)) {
            found.push(id);
            if (found.length >= 3) return found;
        }
    }
    return found;
}

/** A flat import: `using Code;` for the root module, `using X.*;` otherwise. */
function importText(moduleId: string): string {
    return moduleId === "Code" ? "using Code;" : `using ${moduleId}.*;`;
}

function importInsertion(file: FileDeclarations, text: string): TextEdit {
    const usings = [...file.using].sort((a, b) => a.start - b.start);
    if (usings.length > 0) {
        const last = usings[usings.length - 1];
        const endLine = file.index.positionAt(last.end).line;
        const offset =
            endLine + 1 < file.index.lineCount
                ? file.index.offsetAt(endLine + 1, 0)
                : file.text.length;
        const prefix = offset === file.text.length && !file.text.endsWith("\n") ? "\n" : "";
        return {
            range: { start: file.index.positionAt(offset), end: file.index.positionAt(offset) },
            newText: `${prefix}${text}\n`,
        };
    }
    return {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        newText: `${text}\n`,
    };
}

/** Module id of another workspace file, relative to the current file's folder. */
function workspaceModuleId(fromPath: string, toPath: string): string | undefined {
    const fromDir = fromPath.slice(0, Math.max(fromPath.lastIndexOf("\\"), fromPath.lastIndexOf("/")));
    if (!fromDir) return undefined;
    const prefix = toPath.startsWith(fromDir) ? toPath.slice(fromDir.length) : "";
    if (!prefix || !/^[\\/]/.test(prefix)) return undefined;
    const relative = prefix.replace(/^[\\/]+/, "").replace(/\.(v|vox|voxs)$/i, "");
    if (relative.split(/[\\/]/).length > 1) return undefined;
    return relative;
}

/** Quick fixes for the semantic diagnostics under the cursor. */export function codeActions(
    project: ProjectIndex,
    file: FileDeclarations,
    range: Range,
    /** The URI the client used for this document; edits must be keyed by it. */
    uri: string = file.uri,
): CodeAction[] {
    const diagnostics = semanticDiagnostics(project, file).filter((diagnostic) =>
        overlaps(diagnostic.range, range),
    );
    const actions: CodeAction[] = [];

    for (const diagnostic of diagnostics) {
        // Unused imports do not point at a token, so handle them first.
        const unusedImport = /^unused import '(.+)'$/.exec(diagnostic.message);
        if (unusedImport) {
            const action = removeImportAction(file, uri, diagnostic, unusedImport[1]);
            if (action) actions.push(action);
            continue;
        }

        const offset = file.index.offsetAt(
            diagnostic.range.start.line,
            diagnostic.range.start.character,
        );

        // Dead `switch` labels: the whole case can be deleted.
        const unreachable = diagnostic.message.startsWith("unreachable case:");
        const deadDefault = diagnostic.message.startsWith("duplicate 'default':");
        if (unreachable || deadDefault) {
            const caseNode = switchCaseAt(file, offset);
            if (caseNode) {
                actions.push(
                    removeSwitchCaseAction(
                        file,
                        uri,
                        diagnostic,
                        caseNode,
                        unreachable ? "Remove unreachable case" : "Remove dead 'default'",
                    ),
                );
            }
            continue;
        }

        const token = tokenAt(file, offset);
        if (!token) continue;

        const unknownName = /^name '(.+)' is not defined$/.exec(diagnostic.message);
        if (unknownName) {
            const suggestion = closest(unknownName[1], nameCandidates(project, file, offset));
            if (suggestion) {
                actions.push(replacementAction(file, uri, diagnostic, token.start, token.end, suggestion));
            }
            for (const action of importActions(project, file, uri, diagnostic, unknownName[1])) {
                actions.push(action);
            }
            continue;
        }

        const unknownMember = /has no member '(.+)'$/.exec(diagnostic.message);
        if (unknownMember) {
            const suggestion = closest(unknownMember[1], memberCandidates(project, file, offset));
            if (suggestion) {
                actions.push(replacementAction(file, uri, diagnostic, token.start, token.end, suggestion));
            }
            continue;
        }

        const unknownType = /^unknown type '(.+)'$/.exec(diagnostic.message);
        if (unknownType) {
            const suggestion = closest(unknownType[1], typeCandidates(project, file, offset));
            if (suggestion) {
                actions.push(replacementAction(file, uri, diagnostic, token.start, token.end, suggestion));
            }
        }
    }

    return actions;
}

