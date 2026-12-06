import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { URI } from "vscode-uri";
import { STDLIB } from "./paths";

export interface RpcMessage {
    jsonrpc: "2.0";
    id?: number | string;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: unknown;
}

type Handler = (message: RpcMessage) => void;

/**
 * Minimal LSP client used by the integration tests to drive the real server
 * process over stdio, exactly like an editor would.
 */
export class TestClient {
    private child: ChildProcessWithoutNullStreams;
    private buffer = Buffer.alloc(0);
    private nextId = 1;
    private pending = new Map<number, (message: RpcMessage) => void>();
    private listeners: Handler[] = [];
    private notifications: RpcMessage[] = [];
    readonly stderr: string[] = [];

    constructor(serverScript: string) {
        this.child = spawn(process.execPath, [serverScript, "--stdio"], {
            stdio: "pipe",
        });
        this.child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
        this.child.stderr.on("data", (chunk: Buffer) => {
            this.stderr.push(chunk.toString("utf8"));
        });
    }

    private onData(chunk: Buffer): void {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        for (;;) {
            const headerEnd = this.buffer.indexOf("\r\n\r\n");
            if (headerEnd < 0) return;
            const header = this.buffer.subarray(0, headerEnd).toString("ascii");
            const match = /Content-Length:\s*(\d+)/i.exec(header);
            if (!match) {
                this.buffer = this.buffer.subarray(headerEnd + 4);
                continue;
            }
            const length = Number(match[1]);
            const bodyStart = headerEnd + 4;
            if (this.buffer.length < bodyStart + length) return;
            const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
            this.buffer = this.buffer.subarray(bodyStart + length);
            const message = JSON.parse(body) as RpcMessage;
            if (message.id !== undefined && !message.method) {
                const resolver = this.pending.get(Number(message.id));
                if (resolver) {
                    this.pending.delete(Number(message.id));
                    resolver(message);
                }
            } else if (message.method) {
                this.notifications.push(message);
                for (const listener of this.listeners) listener(message);
            }
        }
    }

    private send(payload: object): void {
        const text = JSON.stringify(payload);
        this.child.stdin.write(`Content-Length: ${Buffer.byteLength(text, "utf8")}\r\n\r\n${text}`);
    }

    request(method: string, params: unknown, timeoutMs = 15000): Promise<RpcMessage> {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`timeout: ${method}`));
            }, timeoutMs);
            this.pending.set(id, (message) => {
                clearTimeout(timer);
                resolve(message);
            });
            this.send({ jsonrpc: "2.0", id, method, params });
        });
    }

    notify(method: string, params: unknown): void {
        this.send({ jsonrpc: "2.0", method, params });
    }

    onNotification(listener: Handler): void {
        this.listeners.push(listener);
    }

    async waitForNotification(
        method: string,
        predicate: (params: any) => boolean = () => true,
        timeoutMs = 10000,
    ): Promise<RpcMessage> {
        const existing = this.notifications.find(
            (n) => n.method === method && predicate(n.params),
        );
        if (existing) return existing;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.listeners = this.listeners.filter((l) => l !== listener);
                reject(new Error(`timeout waiting for ${method}`));
            }, timeoutMs);
            const listener: Handler = (message) => {
                if (message.method === method && predicate(message.params)) {
                    clearTimeout(timer);
                    this.listeners = this.listeners.filter((l) => l !== listener);
                    resolve(message);
                }
            };
            this.listeners.push(listener);
        });
    }

    async initialize(rootPath?: string): Promise<RpcMessage> {
        const response = await this.request("initialize", {
            processId: process.pid,
            rootUri: rootPath ? pathToUri(rootPath) : null,
            capabilities: {
                textDocument: {
                    synchronization: { dynamicRegistration: false },
                    publishDiagnostics: { relatedInformation: true },
                },
            },
            initializationOptions: {
                stdlibPath: STDLIB,
            },
        });
        this.notify("initialized", {});
        return response;
    }

    openDocument(uri: string, languageId: string, version: number, text: string): void {
        this.notify("textDocument/didOpen", {
            textDocument: { uri, languageId, version, text },
        });
    }

    changeDocument(uri: string, version: number, text: string): void {
        this.notify("textDocument/didChange", {
            textDocument: { uri, version },
            contentChanges: [{ text }],
        });
    }

    closeDocument(uri: string): void {
        this.notify("textDocument/didClose", { textDocument: { uri } });
    }

    async shutdown(): Promise<void> {
        try {
            await this.request("shutdown", null, 3000);
            this.notify("exit", null);
        } catch {
            // ignore
        }
        this.child.kill();
    }
}

export function pathToUri(filePath: string): string {
    // `URI.file` handles drive letters and POSIX roots; hand-building
    // `file:///<path>` produces an invalid four-slash URI on Linux.
    return URI.file(filePath).toString();
}
