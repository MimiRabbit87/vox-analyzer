import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { URI } from "vscode-uri";
import { pathToUri } from "./lsp-client";

test("pathToUri builds URIs the server can parse", () => {
    // Regression: a hand-built `file:///<path>` produced four slashes on
    // Linux (`file:////home/...`), which makes URI.parse throw and fails the
    // LSP handshake.
    const posix = pathToUri("/home/runner/work/demo.vox");
    assert.equal(posix, "file:///home/runner/work/demo.vox");
    assert.ok(URI.parse(posix).fsPath.endsWith("demo.vox"));

    const local = pathToUri(path.join(process.cwd(), "tmp", "demo.vox"));
    assert.ok(local.startsWith("file:///"));
    assert.ok(URI.parse(local).fsPath.endsWith("demo.vox"));
});
