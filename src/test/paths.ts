import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Where the Vox standard library lives.
 *
 * Resolution order:
 *   1. `VOX_STDLIB` (a local compiler install, or a checkout in CI),
 *   2. the vendored snapshot in `test/fixtures/stdlib` — 32 `.v` files copied
 *      from Vox 2.1.0 (MIT), so the full suite runs on any machine,
 *   3. the default Windows install location.
 */
function resolveStdlib(): string {
    const candidates = [
        process.env.VOX_STDLIB,
        path.join(__dirname, "..", "..", "test", "fixtures", "Lib", "Code"),
        "D:\\VoxCompiler_2.1.0\\Lib\\Code",
    ].filter((candidate): candidate is string => Boolean(candidate));
    for (const candidate of candidates) {
        if (fs.existsSync(path.join(candidate, "math.v"))) return candidate;
    }
    return candidates[0];
}

export const STDLIB = resolveStdlib();

/** Tests that need the real standard library are skipped when it is absent. */
export const hasStdlib = fs.existsSync(path.join(STDLIB, "math.v"));
