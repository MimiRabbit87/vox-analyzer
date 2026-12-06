import * as path from "node:path";
import { TestClient, pathToUri } from "./lsp-client";

/** Kept at module scope so a failure can still show the server's stderr. */
let running: TestClient | undefined;

async function main(): Promise<void> {
    const server = process.env.VOX_SERVER ?? path.join(__dirname, "..", "server.js");
    const client = new TestClient(server);
    running = client;

    const init = await client.initialize(process.cwd());
    if ((init as { error?: unknown }).error) {
        console.log("initialize response:", JSON.stringify(init));
    }
    const capabilities = (init.result as any)?.capabilities ?? {};
    console.log("server:", JSON.stringify((init.result as any)?.serverInfo));
    console.log("sync:", JSON.stringify(capabilities.textDocumentSync));

    const uri = pathToUri(path.join(process.cwd(), "tmp", "smoke.v"));
    const source = [
        "using Code;",
        "using Code.math;",
        "",
        "double x = math.sqrt(2.0);",
        "int[] ys = range(3);",
        "Debug.log(x);",
        "",
    ].join("\n");
    client.openDocument(uri, "vox", 1, source);

    const diags = await client.waitForNotification(
        "textDocument/publishDiagnostics",
        (params) => params.uri === uri,
    );
    console.log("diagnostics:", JSON.stringify((diags.params as any).diagnostics));

    const positionOf = (lineText: string, needle: string) => {
        const line = source.split("\n").findIndex((l) => l.includes(lineText));
        return { line, character: source.split("\n")[line].indexOf(needle) + needle.length };
    };

    const hover = await client.request("textDocument/hover", {
        textDocument: { uri },
        position: positionOf("math.sqrt", "sqrt"),
    });
    const hoverValue = (hover.result as any)?.contents?.value ?? "";
    console.log("hover:", hoverValue.split("\n").slice(0, 4).join(" | "));

    const definition = await client.request("textDocument/definition", {
        textDocument: { uri },
        position: positionOf("math.sqrt", "sqrt"),
    });
    console.log("definition:", JSON.stringify(definition.result));

    const completion = await client.request("textDocument/completion", {
        textDocument: { uri },
        position: positionOf("math.sqrt", "math."),
    });
    const completionLabels = ((completion.result as any[]) ?? []).map((item) => item.label);
    console.log("completion after math.:", completionLabels.slice(0, 12).join(", "));

    const signature = await client.request("textDocument/signatureHelp", {
        textDocument: { uri },
        position: positionOf("math.sqrt", "math.sqrt("),
    });
    console.log(
        "signature:",
        JSON.stringify({
            label: (signature.result as any)?.signatures?.[0]?.label,
            activeParameter: (signature.result as any)?.activeParameter,
        }),
    );

    const highlight = await client.request("textDocument/documentHighlight", {
        textDocument: { uri },
        position: positionOf("double x", "x"),
    });
    console.log("highlights:", JSON.stringify(highlight.result));

    const references = await client.request("textDocument/references", {
        textDocument: { uri },
        position: positionOf("double x", "x"),
        context: { includeDeclaration: true },
    });
    console.log("references:", JSON.stringify(references.result));

    const prepare = await client.request("textDocument/prepareRename", {
        textDocument: { uri },
        position: positionOf("double x", "x"),
    });
    console.log("prepareRename:", JSON.stringify(prepare.result));

    const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
    });
    console.log("documentSymbol:", JSON.stringify(symbols.result));

    const projectSymbols = await client.request("workspace/symbol", { query: "Player" });
    console.log(
        "workspace symbols:",
        JSON.stringify(
            ((projectSymbols.result as any[]) ?? []).map((symbol) => symbol.name).slice(0, 10),
        ),
    );

    const actions = await client.request("textDocument/codeAction", {
        textDocument: { uri },
        range: { start: positionOf("math.sqrt", "sqrt"), end: positionOf("math.sqrt", "sqrt") },
        context: { diagnostics: [] },
    });
    console.log("code actions for valid code:", JSON.stringify(actions.result));

    // Diagnostics for an unresolved import.
    client.changeDocument(uri, 2, "using Code;\nusing Code.nope;\n");
    const bad = await client.waitForNotification(
        "textDocument/publishDiagnostics",
        (params) =>
            params.uri === uri &&
            params.diagnostics.some((d: any) => /Cannot find module/.test(d.message)),
    );
    console.log(
        "unresolved import:",
        JSON.stringify((bad.params as any).diagnostics.map((d: any) => d.message)),
    );

    await client.shutdown();
    if (client.stderr.length) console.log("stderr:", client.stderr.join(""));
}

main().catch((error) => {
    if (running && running.stderr.length > 0) {
        console.error("server stderr:", running.stderr.join(""));
    }
    console.error(error);
    process.exit(1);
});
