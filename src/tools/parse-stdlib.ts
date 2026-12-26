import * as fs from "node:fs";
import * as path from "node:path";
import { LineIndex } from "../lexer/line-index";
import { lex } from "../lexer/lexer";
import { parse } from "../parser/parser";

const ROOT = process.argv[2] ?? process.env.VOX_STDLIB ?? "test\\fixtures\\Lib\\Code";
const SHOW = Number(process.argv[3] ?? 4);

function collect(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === "vendor" || entry.name === "mingw64") continue;
            collect(full, out);
        } else if (/\.(v|voxs|vox)$/i.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

let totalErrors = 0;
let files = 0;
const failures: { file: string; count: number }[] = [];

for (const file of collect(ROOT).sort()) {
    files++;
    const text = fs.readFileSync(file, "utf8");
    const index = new LineIndex(text);
    const { errors: lexErrors, tokens, comments } = lex(text);
    const { errors } = parse(text, tokens, comments);
    const all = [...lexErrors, ...errors];
    if (all.length === 0) continue;
    totalErrors += all.length;
    failures.push({ file, count: all.length });
    console.log(`\n=== ${path.relative(ROOT, file)} : ${all.length} error(s) (lex ${lexErrors.length})`);
    for (const error of all.slice(0, SHOW)) {
        const pos = index.positionAt(error.start);
        const line = index.lineText(pos.line);
        console.log(`  ${pos.line + 1}:${pos.character + 1} ${error.message}`);
        console.log(`    | ${line.trim().slice(0, 140)}`);
    }
}

console.log(`\n${files} files, ${failures.length} with errors, ${totalErrors} errors total.`);
if (totalErrors > 0) process.exitCode = 1;
