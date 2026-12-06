import assert from "node:assert/strict";
import test from "node:test";
import { analyzeDocument } from "../analysis/analyzer";
import { buildDiagnostics } from "../analysis/diagnostics";
import { foldingRanges, selectionRangeAt } from "../analysis/navigation";
import { documentSymbols } from "../analysis/symbols";
import { TextDocument } from "vscode-languageserver-textdocument";

let docId = 0;

function doc(text: string): TextDocument {
    docId++;
    return TextDocument.create(`file:///test-${docId}.v`, "vox", 1, text);
}

const SOURCE = `using Code;

class Foo {
    public int x = 1;

    void bar(int n) {
        if (n > 0) {
            Debug.log(n);
        }
    }
}
`;

test("builds hierarchical document symbols", () => {
    const analysis = analyzeDocument(doc(SOURCE));
    const symbols = documentSymbols(analysis.program, analysis.index);
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0].name, "Foo");
    const children = symbols[0].children ?? [];
    assert.deepEqual(children.map((c) => c.name), ["x", "bar"]);
    assert.equal(children[1].detail, "void bar(int n)");
});

test("builds folding ranges", () => {
    const analysis = analyzeDocument(doc(SOURCE));
    const ranges = foldingRanges(analysis.program, analysis.comments, analysis.index);
    // class body + method body + if body
    assert.ok(ranges.length >= 3, JSON.stringify(ranges));
    assert.ok(ranges.some((r) => r.startLine === 2));
});

test("selection range climbs to the root", () => {
    const analysis = analyzeDocument(doc(SOURCE));
    const offset = SOURCE.indexOf("Debug.log") + 2;
    let range = selectionRangeAt(analysis.program, analysis.index, offset);
    assert.ok(range);
    let depth = 0;
    while (range?.parent) {
        range = range.parent;
        depth++;
    }
    assert.ok(depth >= 3, `depth ${depth}`);
    assert.equal(range?.range.start.line, 0);
});

test("reports syntax errors as diagnostics", () => {
    const analysis = analyzeDocument(doc("using Code;\nint x = ;\n"));
    const diagnostics = buildDiagnostics(analysis.lexErrors, analysis.parseErrors, analysis.index);
    assert.ok(diagnostics.length > 0);
    assert.equal(diagnostics[0].source, "vox");
    assert.equal(diagnostics[0].severity, 1);
});
