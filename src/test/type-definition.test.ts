import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { typeDefinitionAt } from "../features/type-definition";
import { semanticTokens, semanticTokensInRange } from "../analysis/semantic";

const SOURCE = `class Player {
    public int hp = 100;
}

Player make() { return new Player(); }

void test() {
    Player p = make();
    int health = p.hp;
}
`;

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-typed-"));
    const filePath = path.join(dir, "main.v");
    fs.writeFileSync(filePath, SOURCE, "utf8");
    const project = new ProjectIndex({ workspaceRoot: dir });
    const file = project.setFile(filePath, SOURCE);
    return { project, file, dir };
}

test("goes from a variable to its declared type", () => {
    const { project, file, dir } = setup();
    try {
        const offset = SOURCE.indexOf("Player p = make()") + 8;
        const location = typeDefinitionAt(project, file, offset);
        assert.ok(location, "expected a location");
        assert.equal(location.uri.endsWith("main.v"), true);
        assert.equal(location.range.start.line, 0);
        assert.equal(location.range.start.character, 6);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("goes from a call to the return type", () => {
    const { project, file, dir } = setup();
    try {
        const offset = SOURCE.indexOf("make()") + 1;
        const location = typeDefinitionAt(project, file, offset);
        assert.equal(location?.range.start.line, 0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("has no type definition for primitives", () => {
    const { project, file, dir } = setup();
    try {
        const offset = SOURCE.indexOf("health") + 2;
        assert.equal(typeDefinitionAt(project, file, offset), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("range semantic tokens are the subset of the full ones", () => {
    const { project, file, dir } = setup();
    try {
        const all = decode(semanticTokens(project, file));
        const range = decode(
            semanticTokensInRange(project, file, {
                start: { line: 6, character: 0 },
                end: { line: 8, character: 0 },
            }),
        );
        assert.ok(range.length > 0, "expected tokens in the range");
        for (const token of range) {
            assert.ok(token.line >= 6 && token.line <= 8, `token outside the range: ${JSON.stringify(token)}`);
            assert.ok(
                all.some(
                    (other) =>
                        other.line === token.line &&
                        other.character === token.character &&
                        other.length === token.length &&
                        other.type === token.type,
                ),
                `token missing from the full result: ${JSON.stringify(token)}`,
            );
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

/** Decodes the delta-encoded LSP token array. */
function decode(data: number[]): { line: number; character: number; length: number; type: number }[] {
    const result: { line: number; character: number; length: number; type: number }[] = [];
    let line = 0;
    let character = 0;
    for (let index = 0; index < data.length; index += 5) {
        line += data[index];
        character = data[index] === 0 ? character + data[index + 1] : data[index + 1];
        result.push({ line, character, length: data[index + 2], type: data[index + 3] });
    }
    return result;
}
