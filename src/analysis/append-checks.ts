import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { walkAst } from "../parser/ast";
import { hostClass, resolverFor } from "./resolve";
import { toRange } from "./diagnostics";

/**
 * Structural rules for `Append class` blocks, with the compiler's messages:
 *
 * - an append block may only add methods;
 * - the host must be declared `CanAppend`;
 * - two append blocks may not declare the same signature.
 */
export function appendDiagnostics(project: ProjectIndex, file: FileDeclarations): Diagnostic[] {
    const ctx = resolverFor(project, file);
    const diagnostics: Diagnostic[] = [];

    const report = (node: { start: number; end: number }, message: string): void => {
        diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: toRange(file.index, node.start, node.end),
            message,
            source: "vox",
        });
    };

    /** Signatures already added by earlier blocks of the same class. */
    const signatures = new Map<string, { start: number; end: number }>();

    walkAst(file.program, (node) => {
        if (node.kind !== "class" || !node.isAppend) return;

        const host = hostClass(ctx, node.name);
        if (host && !host.isCanAppend) {
            report(
                node.nameToken,
                `cannot 'Append' to class '${node.name}': it is not declared as 'CanAppend'`,
            );
        }

        for (const member of node.members) {
            if (member.kind === "field") {
                report(member, "Append block cannot declare fields");
                continue;
            }
            if (member.kind === "constructor") {
                report(member.nameToken, "Append block cannot define constructor");
                continue;
            }
            if (member.kind !== "function") continue;

            const key = `${node.name}.${member.name}${signatureOf(member)}`;
            if (signatures.has(key)) {
                report(
                    member.nameToken,
                    `Append method '${node.name}.${member.name}()' with the same signature is already defined`,
                );
                continue;
            }
            signatures.set(key, { start: member.nameToken.start, end: member.nameToken.end });
        }
    });

    return diagnostics;
}

/** `(int,string)` — used to tell append overloads apart. */
function signatureOf(member: { params: { type: { name: string } }[] }): string {
    return `(${member.params.map((param) => param.type.name).join(",")})`;
}
