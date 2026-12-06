import * as path from "node:path";
import { ProjectIndex } from "../index/project";
import { hoverAt } from "../features/hover";
import { definitionAt } from "../features/definition";
import { completionAt } from "../features/completion";

const stdlib = process.argv[2] ?? "D:\\VoxCompiler_2.1.0\\Lib\\Code";
const source = `using Code;
using Code.math;

double x = math.sqrt(2.0);
int[] ys = range(3);
Debug.log(x);
`;

const filePath = path.join(process.cwd(), "tmp", "demo.v");
const project = new ProjectIndex({ stdlibPath: stdlib });

function offsetOf(needle: string, occurrence = 0): number {
    let index = -1;
    for (let i = 0; i <= occurrence; i++) {
        index = source.indexOf(needle, index + 1);
    }
    return index + needle.length; // cursor at the end of the word
}

const file = project.setFile(filePath, source);

function showHover(label: string, needle: string, after = true): void {
    const base = offsetOf(needle);
    const offset = after ? base : base - needle.length;
    const hover = hoverAt(project, file, offset);
    console.log(`\n--- hover ${label} ---`);
    console.log(hover ? (hover.contents as any).value : "(none)");
}

function showDefinition(label: string, needle: string): void {
    const location = definitionAt(project, file, offsetOf(needle));
    console.log(`\n--- definition ${label} ---`);
    if (!location) {
        console.log("(none)");
        return;
    }
    const loc = Array.isArray(location) ? location[0] : location;
    const target = project.getFile(
        decodeURIComponent(loc.uri.replace("file:///", "")).replace(/\//g, "\\"),
    );
    console.log(`${loc.uri}  ${JSON.stringify(loc.range)}`);
    if (target) {
        const line = target.index.lineText(loc.range.start.line);
        console.log(`  ${line}`);
    }
}

showHover("sqrt", "math.sqrt");
showHover("Debug.log", "Debug.log");
showHover("range", "range");
showDefinition("sqrt", "sqrt");
showDefinition("range", "range");

const completionOffset = offsetOf("math.sqrt") - "sqrt".length;
const items = completionAt(project, file, completionOffset);
console.log(`\n--- completion after 'math.' (${items.length}) ---`);
console.log(items.slice(0, 25).map((item) => `${item.label}: ${item.detail ?? ""}`).join("\n"));

const bareItems = completionAt(project, file, offsetOf("Debug.log"));
console.log(`\n--- completion at Debug (${bareItems.length}) ---`);
console.log(bareItems.slice(0, 12).map((item) => item.label).join(", "));
