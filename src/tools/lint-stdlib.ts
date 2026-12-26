import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectIndex } from "../index/project";
import { semanticDiagnostics } from "../analysis/checker";

const ROOT = process.argv[2] ?? process.env.VOX_STDLIB ?? "test\\fixtures\\Lib\\Code";

function collect(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== "vendor") collect(full, out);
        } else if (/\.(v|vox|voxs)$/i.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

const project = new ProjectIndex({ stdlibPath: ROOT });
let files = 0;
let total = 0;

for (const filePath of collect(ROOT).sort()) {
    files++;
    const file = project.getFile(filePath);
    if (!file) continue;
    if (file.errors.length > 0) continue;
    const diagnostics = semanticDiagnostics(project, file);
    if (diagnostics.length === 0) continue;
    total += diagnostics.length;
    console.log(`\n=== ${path.relative(ROOT, filePath)} : ${diagnostics.length}`);
    for (const diagnostic of diagnostics.slice(0, 12)) {
        const line = file.index.lineText(diagnostic.range.start.line);
        console.log(
            `  ${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1} ${diagnostic.message}`,
        );
        console.log(`    | ${line.trim().slice(0, 140)}`);
    }
}

console.log(`\n${files} files, ${total} semantic diagnostic(s).`);
