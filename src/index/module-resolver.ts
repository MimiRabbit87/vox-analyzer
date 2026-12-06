import * as fs from "node:fs";
import * as path from "node:path";

export type ResolvedKind = "vox" | "cpp";

export interface ResolvedModulePath {
    path: string;
    kind: ResolvedKind;
}

const VOX_EXTENSIONS = [".v", ".vox", ".voxs"];
const CPP_EXTENSIONS = [".h", ".hpp", ".c", ".cpp"];

/**
 * Resolves `using` module names the way the Vox compiler does:
 * relative to the importing file first, then the configured search roots,
 * then the process working directory.
 */
export class ModuleResolver {
    readonly roots: string[];

    constructor(roots: string[]) {
        this.roots = dedupe(roots.filter((root) => root && root.length > 0));
    }

    /** Full extension probing: `<base>/<module with . -> />` + ext, then directory entry files. */
    resolve(fromFile: string, moduleName: string): ResolvedModulePath | undefined {
        const relative = moduleName.replace(/\./g, path.sep);
        const roots = dedupe([path.dirname(fromFile), ...this.roots, "."]);

        for (const root of roots) {
            const candidate = path.resolve(root, relative);
            for (const extension of [...VOX_EXTENSIONS, ...CPP_EXTENSIONS]) {
                const file = candidate + extension;
                if (isFile(file)) {
                    return { path: file, kind: VOX_EXTENSIONS.includes(extension) ? "vox" : "cpp" };
                }
            }
        }

        // Directory import: `_init_.v`, `_init_.voxs`, then the same-named file.
        const shortName = relative.split(/[\\/]/).pop() ?? relative;
        for (const root of roots) {
            const directory = path.resolve(root, relative);
            if (!isDirectory(directory)) continue;
            for (const name of ["_init_.v", "_init_.vox", "_init_.voxs"]) {
                const file = path.join(directory, name);
                if (isFile(file)) return { path: file, kind: "vox" };
            }
            for (const name of [`${shortName}.v`, `${shortName}.vox`, `${shortName}.voxs`]) {
                const file = path.join(directory, name);
                if (isFile(file)) return { path: file, kind: "vox" };
            }
        }
        return undefined;
    }

    /** `Code.math` -> `vox_mod_Code_math` (matches Parser::sanitizeModuleName). */
    static namespaceOf(moduleName: string): string {
        return "vox_mod_" + moduleName.replace(/[./\\:]/g, "_");
    }

    /** All module ids discoverable under the search roots, for `using` completion. */
    discoverModules(limit = 500): string[] {
        const results = new Set<string>();
        for (const root of [...this.roots, "."]) {
            if (!isDirectory(root)) continue;
            collectModules(root, "", results, limit);
            if (results.size >= limit) break;
        }
        return [...results].sort();
    }
}

function collectModules(directory: string, prefix: string, out: Set<string>, limit: number): void {
    if (out.size >= limit) return;
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (out.size >= limit) return;
        if (entry.name === "vendor" || entry.name === "node_modules" || entry.name.startsWith(".")) {
            continue;
        }
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            collectModules(full, prefix ? `${prefix}.${entry.name}` : entry.name, out, limit);
            continue;
        }
        if (!/\.(v|vox|voxs)$/i.test(entry.name)) continue;
        const base = entry.name.replace(/\.(v|vox|voxs)$/i, "");
        if (base === "_init_") {
            if (prefix) out.add(prefix);
        } else {
            out.add(prefix ? `${prefix}.${base}` : base);
        }
    }
}

function isFile(file: string): boolean {
    try {
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

function isDirectory(directory: string): boolean {
    try {
        return fs.statSync(directory).isDirectory();
    } catch {
        return false;
    }
}

function dedupe(values: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const value of values) {
        const normalized = path.resolve(value);
        const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(normalized);
    }
    return result;
}
