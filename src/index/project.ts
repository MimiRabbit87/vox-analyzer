import * as fs from "node:fs";
import * as path from "node:path";
import { URI } from "vscode-uri";
import {
    ClassInfo,
    DeclInfo,
    EnumInfo,
    FileDeclarations,
    analyzeFile,
} from "./declarations";
import { ModuleResolver } from "./module-resolver";
import { UsingDecl } from "../parser/ast";

export interface ProjectOptions {
    /** `...\Lib\Code` or `...\Lib`; both are accepted. */
    stdlibPath?: string;
    /** `...\VoxCompiler_2.1.0` (contains `vox.exe` and `Lib`). */
    compilerRoot?: string;
    workspaceRoot?: string;
    extraSearchDirs?: string[];
}

export interface ModuleInfo {
    /** Module id as written in `using`, e.g. `Code.math`. */
    id: string;
    namespace: string;
    path: string;
    file?: FileDeclarations;
    /** Aliases usable in code (`math`, `window.ui`, ...). */
    aliases: string[];
    /** True when some importer used `.*` (or `using Code;`). */
    isFlat: boolean;
    /** C++ backing files reached by this module's `using`s. */
    backing: string[];
}

export interface ImportError {
    using: UsingDecl;
    message: string;
}

export interface ImportInfo {
    filePath: string;
    modules: ModuleInfo[];
    aliasModules: Map<string, ModuleInfo>;
    flatModules: ModuleInfo[];
    errors: ImportError[];
}

export class ProjectIndex {
    readonly resolver: ModuleResolver;
    readonly options: ProjectOptions;
    readonly stdlibRoot?: string;
    readonly compilerRoot?: string;

    private readonly files = new Map<string, FileDeclarations>();
    private readonly importCache = new Map<string, ImportInfo>();
    private modulesById: Map<string, ModuleInfo> | undefined;
    private moduleIds: string[] | undefined;

    constructor(options: ProjectOptions) {
        this.options = options;
        this.stdlibRoot = options.stdlibPath ? path.resolve(options.stdlibPath) : undefined;
        this.compilerRoot =
            options.compilerRoot ??
            (this.stdlibRoot
                ? path.basename(this.stdlibRoot).toLowerCase() === "code"
                    ? path.dirname(path.dirname(this.stdlibRoot))
                    : path.dirname(this.stdlibRoot)
                : undefined);

        const roots: string[] = [];
        if (options.workspaceRoot) roots.push(options.workspaceRoot);
        for (const directory of options.extraSearchDirs ?? []) roots.push(directory);
        for (const entry of (process.env.VOX_PATH ?? "").split(path.delimiter)) {
            if (entry.trim()) roots.push(entry.trim());
        }
        if (this.compilerRoot) {
            roots.push(this.compilerRoot);
            roots.push(path.join(this.compilerRoot, "Lib"));
        }
        if (this.stdlibRoot) {
            roots.push(path.dirname(this.stdlibRoot));
            roots.push(this.stdlibRoot);
        }
        roots.push(process.cwd());
        this.resolver = new ModuleResolver(roots);
    }

    // ------------------------------------------------------------------
    // File cache
    // ------------------------------------------------------------------

    getFile(filePath: string): FileDeclarations | undefined {
        const resolved = path.resolve(filePath);
        const cached = this.files.get(resolved);
        if (cached) return cached;
        let text: string;
        try {
            text = fs.readFileSync(resolved, "utf8");
        } catch {
            return undefined;
        }
        return this.setFile(resolved, text);
    }

    /** Replaces a file's contents (open editor buffers win over disk). */
    setFile(filePath: string, text: string): FileDeclarations {
        const resolved = path.resolve(filePath);
        const existing = this.files.get(resolved);
        if (existing && existing.text === text) return existing;
        const declarations = analyzeFile(resolved, text, this.moduleIdFor(resolved));
        this.files.set(resolved, declarations);
        this.importCache.clear();
        return declarations;
    }

    invalidate(filePath: string): void {
        const resolved = path.resolve(filePath);
        this.files.delete(resolved);
        // Other files' cached import graphs point at this file's old
        // declarations, so they have to go too. They are rebuilt lazily.
        this.importCache.clear();
    }

    clearImportCache(): void {
        this.importCache.clear();
    }

    // ------------------------------------------------------------------
    // Standard library
    // ------------------------------------------------------------------

    /** Parses every `.v` under the standard library root once. */
    ensureStdlib(): void {
        if (!this.stdlibRoot || this.moduleIds) return;
        const ids: string[] = [];
        const modules = new Map<string, ModuleInfo>();
        const walk = (directory: string): void => {
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(directory, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                if (entry.name === "vendor" || entry.name === "node_modules") continue;
                const full = path.join(directory, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                    continue;
                }
                if (!/\.(v|vox|voxs)$/i.test(entry.name)) continue;
                const declarations = this.getFile(full);
                if (!declarations) continue;
                const id = this.moduleIdFor(full);
                if (!id) continue;
                ids.push(id);
                modules.set(id, {
                    id,
                    namespace: ModuleResolver.namespaceOf(id),
                    path: full,
                    file: declarations,
                    aliases: aliasesOf(id),
                    isFlat: false,
                    backing: [],
                });
            }
        };
        walk(this.stdlibRoot);
        this.moduleIds = [...new Set(ids)].sort();
        this.modulesById = modules;
    }

    /** All module ids that can be offered after `using `. */
    stdlibModuleIds(): string[] {
        this.ensureStdlib();
        const discovered = this.resolver
            .discoverModules(400)
            .filter((id) => id.startsWith("Code"));
        const all = new Set([...(this.moduleIds ?? []), ...discovered]);
        return [...all].sort();
    }

    moduleIdFor(filePath: string): string | undefined {
        if (!this.stdlibRoot) return undefined;
        const relative = path.relative(this.stdlibRoot, filePath);
        if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
            return moduleIdFromRelative(relative, path.basename(this.stdlibRoot));
        }
        // The open file may belong to another compiler checkout than the
        // configured stdlib (for example while editing stdlib source with an
        // installed compiler on PATH). Recover that checkout's package root by
        // walking up instead of substring-matching the root name: `cpp_code`
        // used to produce ids like `Code.VoxLanguageCompiler.third_party.Lib.Code.heap`.
        const rootName = path.basename(this.stdlibRoot).toLowerCase();
        let directory = path.dirname(path.resolve(filePath));
        while (true) {
            if (path.basename(directory).toLowerCase() === rootName && isPackageRoot(directory)) {
                return moduleIdFromRelative(path.relative(directory, filePath), path.basename(directory));
            }
            const parent = path.dirname(directory);
            if (parent === directory) break;
            directory = parent;
        }
        return undefined;
    }

    // ------------------------------------------------------------------
    // Workspace files
    // ------------------------------------------------------------------

    private workspacePaths: string[] | undefined;

    /** Every `.v` / `.vox` / `.voxs` file under the workspace root (parsed lazily). */
    workspaceFiles(): FileDeclarations[] {
        if (!this.options.workspaceRoot) return [];
        if (!this.workspacePaths) {
            this.workspacePaths = [];
            collectVoxFiles(this.options.workspaceRoot, this.workspacePaths, 5000);
        }
        const result: FileDeclarations[] = [];
        for (const filePath of this.workspacePaths) {
            const file = this.getFile(filePath);
            if (file) result.push(file);
        }
        return result;
    }

    invalidateWorkspaceList(): void {
        this.workspacePaths = undefined;
    }

    // ------------------------------------------------------------------
    // Imports
    // ------------------------------------------------------------------

    importsFor(file: FileDeclarations): ImportInfo {
        const cached = this.importCache.get(file.path);
        if (cached) return cached;

        const info: ImportInfo = {
            filePath: file.path,
            modules: [],
            aliasModules: new Map(),
            flatModules: [],
            errors: [],
        };
        const visited = new Set<string>();

        const visit = (module: ModuleInfo, flat: boolean, withAliases = true): void => {
            module.isFlat = module.isFlat || flat;
            if (visited.has(module.namespace)) return;
            visited.add(module.namespace);
            info.modules.push(module);
            if (withAliases) {
                for (const alias of module.aliases) {
                    if (!info.aliasModules.has(alias)) info.aliasModules.set(alias, module);
                    else if (flat) info.aliasModules.set(alias, module);
                }
            }
            if (flat) info.flatModules.push(module);
            if (!module.file) return;
            for (const using of module.file.using) {
                const resolved = this.resolveUsing(module.file, using);
                if (resolved) visit(resolved, isImportAll(using));
            }
        };

        for (const using of file.using) {
            const module = this.resolveUsing(file, using);
            if (!module) {
                // The compiler words the two import forms differently.
                const label = using.from ? (using.rawPath ?? using.path.join(".")) : using.path.join(".");
                info.errors.push({
                    using,
                    message: using.from
                        ? `Cannot import module '${label}'`
                        : `Cannot find module '${label}'`,
                });
                continue;
            }
            if (using.from && !using.importAll) {
                // 2.3.0 `from X using a, b;` — only those names become visible,
                // and the module itself does not gain a prefix alias.
                const named = this.namedImportModule(module, using, info.errors);
                if (named) {
                    info.modules.push(named);
                    info.flatModules.push(named);
                }
                continue;
            }
            visit(module, isImportAll(using) || using.from === true, using.from !== true);
        }

        this.importCache.set(file.path, info);
        return info;
    }

    /**
     * Builds the flat view of a `from X using a, b;` import: the module's
     * declarations limited to the selected public names.
     */
    private namedImportModule(
        module: ModuleInfo,
        using: UsingDecl,
        errors: ImportError[],
    ): ModuleInfo | undefined {
        const file = module.file;
        if (!file) return undefined;
        const names = using.names ?? [];
        const topLevel = new Map<string, DeclInfo[]>();
        const classes = new Map<string, ClassInfo>();
        const enums = new Map<string, EnumInfo>();
        for (const name of names) {
            const declarations = file.topLevel.get(name)?.filter((decl) => decl.access !== "private");
            if (declarations && declarations.length > 0) topLevel.set(name, declarations);
            const classInfo = file.classes.get(name);
            if (classInfo && classInfo.decl.access !== "private") classes.set(name, classInfo);
            const enumInfo = file.enums.get(name);
            if (enumInfo && enumInfo.decl.access !== "private") enums.set(name, enumInfo);
            if (!topLevel.has(name) && !classes.has(name) && !enums.has(name)) {
                const label = using.rawPath ?? module.id;
                errors.push({ using, message: `module '${label}' has no public symbol '${name}'` });
            }
        }
        return {
            ...module,
            aliases: [],
            isFlat: true,
            file: { ...file, topLevel, classes, enums },
        };
    }

    /**
     * Resolves a module alias a file uses without `using`. Since 2.4.1 the
     * compiler shares namespace knowledge across a program, and stdlib modules
     * such as `Code.window.animation` refer to their enclosing package as
     * `window.*`. The analyzer resolves such an alias to the package that
     * encloses the current file's module.
     */
    moduleAliasFallback(file: FileDeclarations, alias: string): ModuleInfo | undefined {
        const moduleId = this.moduleIdFor(file.path);
        if (!moduleId) return undefined;
        const segments = moduleId.split(".");
        const index = segments.lastIndexOf(alias);
        if (index < 0 || index >= segments.length - 1) return undefined;
        this.ensureStdlib();
        return this.modulesById?.get(segments.slice(0, index + 1).join("."));
    }

    resolveUsing(from: FileDeclarations, using: UsingDecl): ModuleInfo | undefined {
        if (using.from && using.rawPath && using.rawPath.startsWith(".")) {
            return this.resolveRelativeUsing(from, using);
        }
        const baseId = using.path.filter((segment) => segment !== "*").join(".");
        if (!baseId) return undefined;
        // `from window.screen using ...` may omit the `Code.` prefix.
        const ids = [baseId];
        if (using.from && !baseId.startsWith("Code.")) ids.push(`Code.${baseId}`);
        for (const id of ids) {
            const resolved = this.resolveModuleId(from, id);
            if (resolved) return resolved;
        }
        return undefined;
    }

    private resolveModuleId(from: FileDeclarations, id: string): ModuleInfo | undefined {
        // Cached stdlib modules avoid a second parse and keep the id stable.
        if (this.stdlibRoot) {
            this.ensureStdlib();
            const known = this.modulesById?.get(id);
            if (known) return known;
        }
        const resolved = this.resolver.resolve(from.path, id);
        if (!resolved) return undefined;
        if (resolved.kind === "cpp") {
            return {
                id,
                namespace: ModuleResolver.namespaceOf(id),
                path: resolved.path,
                aliases: aliasesOf(id),
                isFlat: false,
                backing: [resolved.path],
            };
        }
        const file = this.getFile(resolved.path);
        if (!file) return undefined;
        return {
            id,
            namespace: ModuleResolver.namespaceOf(id),
            path: resolved.path,
            file,
            aliases: aliasesOf(id),
            isFlat: false,
            backing: [],
        };
    }

    /**
     * 2.3.0 relative import: `.`, `.sub`, `..`, `../..`, `..GameNode`, ...
     * Resolution follows the compiler: `<dir>.v` / `<dir>.voxs` first, then
     * `<dir>/_init_.v`, then `<dir>/<dirname>.v`.
     */
    private resolveRelativeUsing(from: FileDeclarations, using: UsingDecl): ModuleInfo | undefined {
        const rawPath = (using.rawPath ?? "").replace(/\.v(oxs)?$/i, "");
        let index = 0;
        let up = 0;
        while (index < rawPath.length && rawPath[index] === ".") {
            if (rawPath[index + 1] === ".") {
                up++;
                index += 2;
            } else {
                index++;
            }
            if (rawPath[index] === "/") index++;
        }
        const sub = rawPath.slice(index);
        let dir = path.dirname(from.path);
        for (let level = 0; level < up; level++) dir = path.dirname(dir);
        if (sub) dir = path.join(dir, ...sub.split("/").filter(Boolean));

        const exists = (candidate: string): boolean => {
            try {
                return fs.statSync(candidate).isFile();
            } catch {
                return false;
            }
        };

        const candidates: string[] = [];
        for (const extension of [".v", ".voxs"]) {
            if (sub && exists(dir + extension)) candidates.push(dir + extension);
        }
        if (candidates.length === 0) {
            for (const extension of [".v", ".voxs"]) {
                if (exists(path.join(dir, `_init_${extension}`))) candidates.push(path.join(dir, `_init_${extension}`));
            }
        }
        if (candidates.length === 0) {
            const name = path.basename(dir);
            for (const extension of [".v", ".voxs"]) {
                if (exists(path.join(dir, `${name}${extension}`))) candidates.push(path.join(dir, `${name}${extension}`));
            }
        }
        const target = candidates[0];
        if (!target) return undefined;
        const file = this.getFile(target);
        if (!file) return undefined;
        const base = path.basename(target).replace(/\.v(oxs)?$/i, "");
        const id = `vox_mod_${base}`;
        return {
            id,
            namespace: ModuleResolver.namespaceOf(id),
            path: target,
            file,
            aliases: [],
            isFlat: false,
            backing: [],
        };
    }
}

/** `using X.*` and `using Code;` both flat-import a module. */
export function isImportAll(using: UsingDecl): boolean {
    return using.importAll;
}

export function aliasesOf(moduleId: string): string[] {
    const segments = moduleId.split(".");
    const aliases: string[] = [];
    if (segments.length > 0) aliases.push(segments[segments.length - 1]);
    const withoutCode = moduleId.startsWith("Code.") ? moduleId.slice("Code.".length) : moduleId;
    if (withoutCode !== aliases[0]) aliases.push(withoutCode);
    return aliases;
}

function moduleIdFromRelative(relative: string, rootName: string): string {
    const normalized = relative.replace(/\\/g, "/");
    const withoutExtension = normalized.replace(/\.(v|vox|voxs)$/i, "");
    const segments = withoutExtension.split("/").filter(Boolean);
    if (segments[segments.length - 1] === "_init_") segments.pop();
    return [rootName, ...segments].join(".");
}

/** A Vox package root is a directory with an `_init_.v` entry module. */
function isPackageRoot(directory: string): boolean {
    try {
        return fs.statSync(path.join(directory, "_init_.v")).isFile();
    } catch {
        return false;
    }
}

export function pathOfUri(uri: string): string {
    return URI.parse(uri).fsPath;
}

const SKIPPED_DIRECTORIES = new Set([
    "node_modules",
    ".git",
    "dist",
    "out",
    "build",
    "vendor",
    "tmp",
    ".vscode",
]);

function collectVoxFiles(directory: string, out: string[], limit: number): void {
    if (out.length >= limit) return;
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (out.length >= limit) return;
        if (entry.name.startsWith(".") && entry.name !== ".") continue;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
            collectVoxFiles(full, out, limit);
        } else if (/\.(v|vox|voxs)$/i.test(entry.name)) {
            out.push(full);
        }
    }
}
