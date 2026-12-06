// Runs every compiled `*.test.js` under dist/test with the built-in test runner.
//
// `node --test dist/test/` only started treating a directory as a search root
// in newer Node releases, and passing a glob needs Node 22, so the file list is
// built here to behave the same on Node 18, 20, 22 and 24.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const dir = path.join(process.cwd(), "dist", "test");
if (!fs.existsSync(dir)) {
    console.error(`missing ${dir}; run "npm run build" first`);
    process.exit(1);
}

const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => path.join(dir, name));

if (files.length === 0) {
    console.error(`no *.test.js files in ${dir}`);
    process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], {
    stdio: "inherit",
});

process.exit(result.status ?? 1);
