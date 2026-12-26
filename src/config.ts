import * as fs from "node:fs";
import * as path from "node:path";

export interface ResolvedPaths {
    stdlibPath?: string;
    compilerRoot?: string;
}

/**
 * Locates the Vox compiler installation the same way the CLI does:
 * an explicit setting first, then `vox` on PATH, then the usual install dirs.
 */
export function resolvePaths(options: {
    stdlibPath?: string;
    compilerRoot?: string;
    compilerPath?: string;
    workspaceRoot?: string;
}): ResolvedPaths {
    if (options.stdlibPath) {
        const stdlib = normalizeStdlib(options.stdlibPath);
        return { stdlibPath: stdlib, compilerRoot: options.compilerRoot ?? inferRoot(stdlib) };
    }
    if (options.compilerPath) {
        const root = path.dirname(path.resolve(options.compilerPath));
        return { stdlibPath: stdlibUnder(root), compilerRoot: root };
    }
    if (options.compilerRoot) {
        return { stdlibPath: stdlibUnder(options.compilerRoot), compilerRoot: options.compilerRoot };
    }

    const fromEnv = process.env.VOX_STDLIB ?? process.env.VOX_PATH;
    if (fromEnv) {
        const candidate = fromEnv.split(path.delimiter).find((entry) => entry.trim().length > 0);
        if (candidate) {
            const stdlib = normalizeStdlib(candidate.trim());
            if (stdlib) return { stdlibPath: stdlib, compilerRoot: inferRoot(stdlib) };
        }
    }

    const bundled = findBundledStdlib(options.workspaceRoot);
    if (bundled) {
        return {
            stdlibPath: bundled.stdlibPath,
            compilerRoot: options.compilerRoot ?? bundled.compilerRoot,
        };
    }

    const root = findCompilerRoot();
    if (root) return { stdlibPath: stdlibUnder(root), compilerRoot: root };
    return {};
}

/**
 * Vox 2.4.1 ships its standard library in a source checkout at
 * `third_party/Lib/Code` (older installs use `Lib/Code`). When the workspace
 * is the compiler itself, or lives inside the stdlib, use that copy instead of
 * an older installed compiler on PATH — otherwise its files are not recognised
 * as vendor code and get spurious diagnostics.
 */
function findBundledStdlib(
    workspaceRoot: string | undefined,
): { stdlibPath: string; compilerRoot?: string } | undefined {
    if (!workspaceRoot) return undefined;
    let directory = path.resolve(workspaceRoot);
    for (let depth = 0; depth < 6; depth++) {
        for (const candidate of [
            path.join(directory, "Lib", "Code"),
            path.join(directory, "third_party", "Lib", "Code"),
        ]) {
            if (isFile(path.join(candidate, "_init_.v"))) {
                return { stdlibPath: candidate, compilerRoot: directory };
            }
        }
        const direct = normalizeStdlib(directory);
        if (direct && path.basename(direct).toLowerCase() === "code") {
            return { stdlibPath: direct, compilerRoot: inferRoot(direct) };
        }
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    return undefined;
}

function findCompilerRoot(): string | undefined {
    const executable = process.platform === "win32" ? "vox.exe" : "vox";
    for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
        if (!directory) continue;
        const candidate = path.join(directory, executable);
        if (isFile(candidate)) return path.dirname(candidate);
    }
    const guesses = [
        "D:\\VoxCompiler_2.1.0",
        "C:\\VoxCompiler_2.1.0",
        "C:\\Program Files\\VoxCompiler",
        "/usr/local/vox",
        "/opt/vox",
    ];
    for (const guess of guesses) {
        if (stdlibUnder(guess)) return guess;
    }
    return undefined;
}

/** Accepts both `<root>` (containing `Lib/Code`) and `<root>/Lib/Code`. */
export function normalizeStdlib(candidate: string): string | undefined {
    const resolved = path.resolve(candidate);
    if (isDirectory(resolved)) {
        if (isFile(path.join(resolved, "_init_.v"))) return resolved;
        const nested = path.join(resolved, "Lib", "Code");
        if (isFile(path.join(nested, "_init_.v"))) return nested;
        const code = path.join(resolved, "Code");
        if (isFile(path.join(code, "_init_.v"))) return code;
    }
    return undefined;
}

function stdlibUnder(root: string): string | undefined {
    const candidate = path.join(root, "Lib", "Code");
    return isFile(path.join(candidate, "_init_.v")) ? candidate : undefined;
}

function inferRoot(stdlib: string | undefined): string | undefined {
    if (!stdlib) return undefined;
    const parent = path.dirname(stdlib);
    return path.basename(parent).toLowerCase() === "lib" ? path.dirname(parent) : parent;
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
