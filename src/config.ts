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

    const root = findCompilerRoot();
    if (root) return { stdlibPath: stdlibUnder(root), compilerRoot: root };
    return {};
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
