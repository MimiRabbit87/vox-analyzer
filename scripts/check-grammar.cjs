// Validates the compiled tree-sitter-vox grammar and the Zed queries without an
// editor: it loads `vox-grammar/vox.wasm` through web-tree-sitter, parses the
// given files (defaulting to demo.vox, plus the standard library when it exists)
// and compiles every query in `vox-grammar/queries/`.
//
//   node scripts/check-grammar.cjs [file...]
//
// Exits non-zero when a file produces ERROR/MISSING nodes or a query fails to
// compile. Set VOX_WASM to check a different module.
const fs = require("fs");
const path = require("path");
const { Parser, Language, Query } = require("web-tree-sitter");

const root = path.resolve(__dirname, "..");
const grammarDir = path.join(root, "vox-grammar");
const wasmPath = process.env.VOX_WASM || path.join(grammarDir, "vox.wasm");
const queriesDir = path.join(grammarDir, "queries");

/** `VOX_STDLIB`, the vendored snapshot, or the default install location. */
function resolveStdlib() {
    const candidates = [
        process.env.VOX_STDLIB,
        path.join(root, "test", "fixtures", "Lib", "Code"),
        "D:\\VoxCompiler_2.1.0\\Lib\\Code",
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (fs.existsSync(path.join(candidate, "math.v"))) return candidate;
    }
    return candidates[0];
}

const stdlibDir = resolveStdlib();

const QUERY_NAMES = ["highlights", "brackets", "indents", "outline"];

function collectFiles(args) {
    if (args.length > 0) {
        return args.map((file) => path.resolve(file));
    }
    const files = [path.join(root, "demo.vox")];
    const samples = path.join(grammarDir, "samples", "constructs.v");
    if (fs.existsSync(samples)) {
        files.push(samples);
    }
    if (fs.existsSync(stdlibDir)) {
        const walk = (directory) => {
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
                const full = path.join(directory, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                } else if (entry.name.endsWith(".v")) {
                    files.push(full);
                }
            }
        };
        walk(stdlibDir);
    }
    return files;
}

function walkTree(node, visit) {
    visit(node);
    for (let index = 0; index < node.childCount; index++) {
        const child = node.child(index);
        if (child) {
            walkTree(child, visit);
        }
    }
}

async function main() {
    if (!fs.existsSync(wasmPath)) {
        throw new Error(`missing ${wasmPath}; run scripts/build-grammar-wasm.ps1`);
    }

    await Parser.init();
    const language = await Language.load(wasmPath);
    const parser = new Parser();
    parser.setLanguage(language);

    const queries = new Map();
    for (const name of QUERY_NAMES) {
        const file = path.join(queriesDir, `${name}.scm`);
        queries.set(name, new Query(language, fs.readFileSync(file, "utf8")));
    }

    const files = collectFiles(process.argv.slice(2));
    let problems = 0;
    for (const file of files) {
        const tree = parser.parse(fs.readFileSync(file, "utf8"));
        const reported = [];
        let nodes = 0;
        walkTree(tree.rootNode, (node) => {
            nodes++;
            if (node.type === "ERROR" || node.isMissing) {
                reported.push(
                    `${node.isMissing ? "MISSING" : "ERROR"} "${node.text.slice(0, 30).replace(/\n/g, "\\n")}" ` +
                    `at ${node.startPosition.row + 1}:${node.startPosition.column + 1}`,
                );
            }
        });

        for (const query of queries.values()) {
            for (const match of query.matches(tree.rootNode)) {
                for (const capture of match.captures) {
                    // Touching every capture also exercises capture name lookup.
                    void capture.name;
                }
            }
        }

        problems += reported.length;
        const relative = path.relative(root, file);
        console.log(`${relative}: nodes=${nodes} problems=${reported.length}`);
        for (const line of reported.slice(0, 5)) {
            console.log(`  ${line}`);
        }
    }

    console.log(`files=${files.length} problems=${problems}`);
    process.exit(problems === 0 ? 0 : 1);
}

main().catch((error) => {
    console.error(error.message || error);
    process.exit(2);
});
