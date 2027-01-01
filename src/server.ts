#!/usr/bin/env node
import {
    createConnection,
    CodeActionKind,
    Diagnostic,
    DiagnosticSeverity,
    InitializeParams,
    InitializeResult,
    ProposedFeatures,
    TextDocumentSyncKind,
    TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";
import * as path from "node:path";
import * as fs from "node:fs";
import { resolvePaths } from "./config";
import { buildDiagnostics, toRange } from "./analysis/diagnostics";
import { semanticDiagnostics } from "./analysis/checker";
import { FileDeclarations } from "./index/declarations";
import { ProjectIndex } from "./index/project";
import { hoverAt } from "./features/hover";
import { definitionAt } from "./features/definition";
import { completionAt } from "./features/completion";
import { documentSymbols } from "./analysis/symbols";
import { foldingRanges, selectionRangeAt } from "./analysis/navigation";
import {
    highlightsAt,
    prepareRenameAt,
    referencesAt,
    renameAt,
} from "./features/references";
import { signatureHelpAt } from "./features/signature";
import { workspaceSymbols } from "./features/workspace-symbols";
import { codeActions } from "./features/code-actions";
import { organizeImports } from "./features/organize-imports";
import { inlayHints } from "./features/inlay-hints";
import {
    incomingCalls,
    outgoingCalls,
    prepareCallHierarchy,
} from "./features/call-hierarchy";
import { formatDocument, formatRange, FormatOptions } from "./features/format";
import {
    semanticTokens,
    semanticTokensInRange,
    TOKEN_MODIFIERS,
    TOKEN_TYPES,
} from "./analysis/semantic";
import { typeDefinitionAt } from "./features/type-definition";

const VERSION = "0.24.5";

function printHelp(): void {
    process.stdout.write(
        [
            `vox-analyzer ${VERSION} - language server for the Vox language`,
            "",
            "Usage:",
            "  vox-analyzer --stdio        Run the language server over stdio",
            "  vox-analyzer --version      Print the version",
            "  vox-analyzer --help         Print this help",
            "",
        ].join("\n"),
    );
}

const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
}
if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    process.exit(0);
}

/** `vox-lsp --check file.v` prints diagnostics without starting the server. */
function runCheck(target: string, settings: VoxSettings): never {
    const filePath = path.resolve(target);
    const text = fs.readFileSync(filePath, "utf8");
    const paths = resolvePaths({
        stdlibPath: settings.stdlibPath,
        compilerRoot: settings.compilerRoot,
        compilerPath: settings.compilerPath,
    });
    const project = new ProjectIndex({
        stdlibPath: paths.stdlibPath,
        compilerRoot: paths.compilerRoot,
        workspaceRoot: path.dirname(filePath),
    });
    const file = project.setFile(filePath, text);
    const diagnostics: Diagnostic[] = buildDiagnostics([], file.errors, file.index);
    for (const error of project.importsFor(file).errors) {
        diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: toRange(file.index, error.using.start, error.using.end),
            message: error.message,
            source: "vox",
        });
    }

    process.stdout.write(`file: ${filePath}\n`);
    process.stdout.write(`stdlib: ${paths.stdlibPath ?? "(not found)"}\n`);
    process.stdout.write(`declarations: ${file.topLevel.size}, classes: ${file.classes.size}\n`);
    if (file.errors.length === 0 && settings.semanticDiagnostics !== false) {
        diagnostics.push(...semanticDiagnostics(project, file));
    }
    for (const diagnostic of diagnostics) {
        process.stdout.write(
            `${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1} ` +
                `${diagnostic.severity === DiagnosticSeverity.Error ? "error" : "warning"}: ${diagnostic.message}\n`,
        );
    }
    process.stdout.write(`${diagnostics.length} diagnostic(s)\n`);
    process.exit(diagnostics.length > 0 ? 1 : 0);
}

if (argv[0] === "--check") {
    const target = argv[1];
    if (!target) {
        process.stderr.write("usage: vox-lsp --check <file.v>\n");
        process.exit(2);
    }
    runCheck(target, {});
}

interface VoxSettings {
    stdlibPath?: string;
    compilerPath?: string;
    compilerRoot?: string;
    extraSearchDirs?: string[];
    semanticDiagnostics?: boolean;
    diagnosticLanguage?: "en" | "zh-CN";
    /** Formatter: hard line width (default 120). */
    formatWidth?: number;
    /** Formatter: statements up to this width stay on one line (default 80). */
    formatForceOneLine?: number;
    /** Formatter: indentation width in spaces (default 4). */
    formatIndentWidth?: number;
    /** Show parameter-name inlay hints at call sites (default true). */
    inlayHints?: boolean;
}

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
let settings: VoxSettings = {};
let project = new ProjectIndex({});
let workspaceRoot: string | undefined;
let clientSupportsSnippets = false;

/** (Re)builds the workspace index from the current settings. */
function createProject(): void {
    const paths = resolvePaths({
        stdlibPath: settings.stdlibPath,
        compilerRoot: settings.compilerRoot,
        compilerPath: settings.compilerPath,
        workspaceRoot,
    });
    project = new ProjectIndex({
        stdlibPath: paths.stdlibPath,
        compilerRoot: paths.compilerRoot,
        workspaceRoot,
        extraSearchDirs: settings.extraSearchDirs,
    });
}

/** Settings that require rebuilding the index when they change. */
function indexSettings(): string {
    return JSON.stringify([
        settings.stdlibPath,
        settings.compilerRoot,
        settings.compilerPath,
        settings.extraSearchDirs,
    ]);
}

/** `fsPath` of an LSP URI; an invalid URI must not fail the handshake. */
function fsPathOf(uri: string | null | undefined): string | undefined {
    if (!uri) return undefined;
    try {
        return URI.parse(uri).fsPath;
    } catch {
        return undefined;
    }
}

/**
 * Absolute path of a document or workspace URI, or `undefined` when it does not
 * name a real file. `untitled:` buffers and `git:` views have no path on disk,
 * and a bare `file://` resolves to the drive root, which must never be indexed.
 */
function fileSystemPathOf(uri: string | null | undefined): string | undefined {
    if (!uri) return undefined;
    let parsed: URI;
    try {
        parsed = URI.parse(uri);
    } catch {
        return undefined;
    }
    if (parsed.scheme !== "file") return undefined;
    const filePath = parsed.fsPath;
    if (!filePath || !path.isAbsolute(filePath)) return undefined;
    const resolved = path.resolve(filePath);
    // A drive root is a filesystem boundary, not a project.
    return path.dirname(resolved) === resolved ? undefined : resolved;
}

function pathOf(document: TextDocument): string {
    // Documents without a file on disk still need a stable, unique index key.
    return fileSystemPathOf(document.uri) ?? document.uri;
}

/** True when `filePath` lives inside `root`. */
function isInsideRoot(root: string | undefined, filePath: string): boolean {
    if (!root) return false;
    const relative = path.relative(root, filePath);
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function fileOf(document: TextDocument): FileDeclarations {
    return project.setFile(pathOf(document), document.getText());
}

function revalidateAll(): void {
    for (const document of documents.all()) validate(document);
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
    settings = (params.initializationOptions ?? {}) as VoxSettings;
    clientSupportsSnippets =
        params.capabilities.textDocument?.completion?.completionItem?.snippetSupport === true;
    const folders = params.workspaceFolders?.[0]?.uri;
    // Only a real directory can be a workspace; `file://` or a `git:` view would
    // otherwise make the index scan an entire drive.
    workspaceRoot = fileSystemPathOf(params.rootUri) ?? fileSystemPathOf(folders);
    // A broken or partial compiler install must not fail the handshake: the
    // server still offers parsing and formatting without a standard library.
    try {
        createProject();
        project.ensureStdlib();
    } catch (error) {
        connection.console.error(`failed to build the project index: ${String(error)}`);
    }
    return {
        serverInfo: { name: "vox-analyzer", version: VERSION },
        capabilities: {
            textDocumentSync: {
                openClose: true,
                change: TextDocumentSyncKind.Incremental,
                save: { includeText: false },
            },
            documentSymbolProvider: true,
            hoverProvider: true,
            definitionProvider: true,
            typeDefinitionProvider: true,
            referencesProvider: true,
            documentHighlightProvider: true,
            completionProvider: {
                triggerCharacters: [".", " ", ":", "$", "@"],
                resolveProvider: false,
            },
            signatureHelpProvider: { triggerCharacters: ["(", ","] },
            foldingRangeProvider: true,
            selectionRangeProvider: true,
            renameProvider: { prepareProvider: true },
            workspaceSymbolProvider: true,
            codeActionProvider: {
                codeActionKinds: [
                    CodeActionKind.QuickFix,
                    CodeActionKind.SourceOrganizeImports,
                ],
            },
            inlayHintProvider: true,
            callHierarchyProvider: true,
            documentFormattingProvider: true,
            documentRangeFormattingProvider: true,
            semanticTokensProvider: {
                legend: {
                    tokenTypes: [...TOKEN_TYPES],
                    tokenModifiers: [...TOKEN_MODIFIERS],
                },
                full: true,
                range: true,
            },
        },
    };
});

connection.onInitialized(() => {
    connection.console.info(
        `vox-analyzer ${VERSION} ready (stdlib: ${settings.stdlibPath ?? "not configured"})`,
    );
    // Warm the standard library index in the background so the first hover is fast.
    try {
        project.ensureStdlib();
    } catch (error) {
        connection.console.error(`failed to index the standard library: ${String(error)}`);
    }
});

function validate(document: TextDocument): void {
    try {
        validateNow(document);
    } catch (error) {
        // Notifications and debounce timers run outside the JSON-RPC request
        // wrapper, so an exception here would terminate the server process.
        connection.console.error(`failed to analyze ${document.uri}: ${String(error)}`);
    }
}

function validateNow(document: TextDocument): void {
    const file = fileOf(document);
    const diagnostics: Diagnostic[] = buildDiagnostics([], file.errors, file.index);

    // Unresolved `using` imports get the compiler's message.
    for (const error of project.importsFor(file).errors) {
        diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: toRange(file.index, error.using.start, error.using.end),
            message: error.message,
            source: "vox",
        });
    }

    // Semantic checks only make sense on a syntactically valid tree.
    if (file.errors.length === 0 && settings.semanticDiagnostics !== false) {
        diagnostics.push(...semanticDiagnostics(project, file));
    }

    connection.sendDiagnostics({ uri: document.uri, diagnostics });
}

documents.onDidOpen((event) => {
    validate(event.document);
});

// Semantic checks cost a few hundred milliseconds on a large file, so typing is
// debounced: the diagnostics always describe the latest text, just not every
// intermediate keystroke.
const pendingValidation = new Map<string, NodeJS.Timeout>();

function scheduleValidate(document: TextDocument): void {
    const uri = document.uri;
    const existing = pendingValidation.get(uri);
    if (existing) clearTimeout(existing);
    pendingValidation.set(
        uri,
        setTimeout(() => {
            pendingValidation.delete(uri);
            const current = documents.get(uri);
            if (current) validate(current);
        }, 120),
    );
}

documents.onDidChangeContent((event) => scheduleValidate(event.document));

/** Editors can push settings at runtime (`workspace/didChangeConfiguration`). */
connection.onDidChangeConfiguration((params) => {
    const incoming = (params.settings ?? {}) as VoxSettings;
    const before = indexSettings();
    settings = { ...settings, ...incoming };
    if (indexSettings() !== before) {
        createProject();
        project.ensureStdlib();
    }
    revalidateAll();
});

/** A file changed on disk outside the editor: drop the cached parse. */
connection.onDidChangeWatchedFiles((params) => {
    let invalidated = false;
    for (const change of params.changes) {
        const filePath = fsPathOf(change.uri);
        if (!filePath) continue;
        project.invalidate(filePath);
        invalidated = true;
    }
    if (invalidated) {
        project.invalidateWorkspaceList();
        revalidateAll();
    }
});
documents.onDidSave((event) => validate(event.document));
documents.onDidClose((event) => {
    const timer = pendingValidation.get(event.document.uri);
    if (timer) clearTimeout(timer);
    pendingValidation.delete(event.document.uri);
    connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
});

connection.onDocumentSymbol((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    return documentSymbols(file.program, file.index);
});

connection.onFoldingRanges((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    return foldingRanges(file.program, file.comments, file.index);
});

connection.onSelectionRanges((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    return params.positions
        .map((position) => {
            const offset = file.index.offsetAt(position.line, position.character);
            return selectionRangeAt(file.program, file.index, offset);
        })
        .filter((range) => range !== undefined);
});

connection.onHover((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return hoverAt(project, file, offset);
});

connection.onDefinition((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return definitionAt(project, file, offset);
});

connection.onTypeDefinition((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return typeDefinitionAt(project, file, offset);
});

connection.onCompletion((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return completionAt(project, file, offset, { snippets: clientSupportsSnippets });
});

connection.onReferences((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return referencesAt(project, file, offset, params.context?.includeDeclaration ?? true);
});

connection.onDocumentHighlight((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return highlightsAt(project, file, offset);
});

connection.onSignatureHelp((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return signatureHelpAt(project, file, offset);
});

connection.onPrepareRename((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return prepareRenameAt(project, file, offset);
});

connection.onRenameRequest((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return renameAt(project, file, offset, params.newName);
});

connection.onWorkspaceSymbol((params) => workspaceSymbols(project, params.query));

connection.onCodeAction((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    // Same rule as formatting: the compiler's own sources are never rewritten.
    if (isVendorPath(project, file.path)) return [];
    const actions = codeActions(project, file, params.range, params.textDocument.uri);
    const requested = params.context?.only ?? [];
    const wantsOrganize =
        requested.length === 0 ||
        requested.some(
            (kind) =>
                kind === CodeActionKind.SourceOrganizeImports ||
                kind.startsWith(CodeActionKind.SourceOrganizeImports),
        );
    if (wantsOrganize) {
        const edits = organizeImports(file);
        if (edits.length > 0) {
            actions.push({
                title: "Organize imports",
                kind: CodeActionKind.SourceOrganizeImports,
                edit: { changes: { [params.textDocument.uri]: edits } },
            });
        }
    }
    return actions;
});

connection.languages.inlayHint.on((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    return inlayHints(project, file, params.range, {
        parameterNames: settings.inlayHints !== false,
    });
});

connection.languages.callHierarchy.onPrepare((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    const offset = file.index.offsetAt(params.position.line, params.position.character);
    return prepareCallHierarchy(project, file, offset);
});

connection.languages.callHierarchy.onIncomingCalls((params) => {
    // The item's URI may be spelled differently than the opened document's
    // (`file:///d%3A/...` vs `file:///D:/...`), so resolve through the data.
    const data = params.item.data as { filePath?: string } | undefined;
    const file = indexedFile(data?.filePath);
    if (!file) return [];
    return incomingCalls(project, file, params.item);
});

connection.languages.callHierarchy.onOutgoingCalls((params) => {
    const data = params.item.data as { filePath?: string } | undefined;
    const file = indexedFile(data?.filePath);
    if (!file) return [];
    return outgoingCalls(project, file, params.item);
});

connection.languages.semanticTokens.on((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return { data: [] };
    const file = fileOf(document);
    return { data: semanticTokens(project, file) };
});

connection.languages.semanticTokens.onRange((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return { data: [] };
    const file = fileOf(document);
    return { data: semanticTokensInRange(project, file, params.range) };
});

/** Formatter settings from `initializationOptions`, overridden by the editor's tab size. */
function formatterOptions(params: { options?: { tabSize?: number } }): FormatOptions {
    const indentWidth = settings.formatIndentWidth ?? params.options?.tabSize ?? 4;
    return {
        maxWidth: settings.formatWidth,
        forceOneLine: settings.formatForceOneLine,
        indent: " ".repeat(Math.max(1, Math.min(8, Math.round(indentWidth)))),
    };
}

connection.onDocumentFormatting((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    // Never rewrite vendor code: formatting the compiler's Lib/Code would
    // silently "modernise" the standard library that ships with the compiler.
    if (isVendorPath(project, file.path)) return [];
    return formatDocument(file, formatterOptions(params));
});

connection.onDocumentRangeFormatting((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const file = fileOf(document);
    if (isVendorPath(project, file.path)) return [];
    return formatRange(file, params.range, formatterOptions(params));
});

/** True for files inside the compiler install (standard library, headers). */
function isVendorPath(project: ProjectIndex, filePath: string): boolean {
    return isInsideRoot(project.stdlibRoot, filePath) || isInsideRoot(project.compilerRoot, filePath);
}

/**
 * Resolves a path that arrived from a client payload (call-hierarchy item data)
 * only when it lies in one of the indexed roots.
 */
function indexedFile(filePath: string | undefined): FileDeclarations | undefined {
    if (!filePath || !path.isAbsolute(filePath)) return undefined;
    const roots = [
        project.options.workspaceRoot,
        project.stdlibRoot,
        project.compilerRoot,
        ...(project.options.extraSearchDirs ?? []),
    ];
    if (!roots.some((root) => root && isInsideRoot(root, filePath))) return undefined;
    return project.getFile(filePath);
}

documents.listen(connection);
connection.listen();
