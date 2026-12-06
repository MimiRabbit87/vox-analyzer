import { ParameterInformation, SignatureHelp, SignatureInformation } from "vscode-languageserver";
import { DeclInfo, FileDeclarations, typeRefToString } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import {
    callCandidates,
    findClass,
    renderParamInfo,
    resolverFor,
    signatureOf,
} from "../analysis/resolve";
import { TokenKind } from "../lexer/token";
import { AstNode, Expression, TypeRef, forEachChild } from "../parser/ast";

/** Signature help inside a call (`foo(`), a constructor (`new Foo(`) or an attribute. */
export function signatureHelpAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): SignatureHelp | null {
    const ctx = resolverFor(project, file);
    const call = findCallAt(file, offset);
    if (!call) return null;

    const candidates = signaturesForCall(project, file, call, offset);
    if (candidates.length === 0) return null;

    const activeParameter = countArguments(file, call.calleeEnd, offset);
    const signatures: SignatureInformation[] = candidates.map((decl) => {
        const parameters: ParameterInformation[] = (decl.params ?? []).map((param) => ({
            label: renderParamInfo(param),
            documentation: param.defaultValue ? `Default: \`${param.defaultValue}\`` : undefined,
        }));
        return {
            label: signatureOf(decl),
            documentation: decl.doc,
            parameters,
        };
    });

    const parameters = signatures[0].parameters ?? [];
    return {
        signatures,
        activeSignature: 0,
        activeParameter: parameters.length === 0 ? 0 : Math.min(activeParameter, parameters.length - 1),
    };
}

interface CallSite {
    calleeEnd: number;
    /** The callee expression node (`Identifier`, `MemberAccess`, ...). */
    callee: Expression;
    newType?: TypeRef;
}

function findCallAt(file: FileDeclarations, offset: number): CallSite | undefined {
    let best: CallSite | undefined;
    let bestSize = Number.MAX_SAFE_INTEGER;
    const visit = (node: AstNode): void => {
        if (node.kind === "call") {
            if (node.start <= offset && offset <= node.end && offset >= node.callee.end) {
                const size = node.end - node.start;
                if (size < bestSize) {
                    best = { callee: node.callee, calleeEnd: node.callee.end };
                    bestSize = size;
                }
            }
        } else if (node.kind === "new") {
            if (node.start <= offset && offset <= node.end) {
                const size = node.end - node.start;
                if (size < bestSize) {
                    best = {
                        callee: {
                            kind: "identifier",
                            name: node.type.name,
                            nameToken: node.type.segmentTokens[0],
                            start: node.type.start,
                            end: node.type.end,
                        } as Expression,
                        calleeEnd: node.type.end,
                        newType: node.type,
                    };
                    bestSize = size;
                }
            }
        }
        forEachChild(node, visit);
    };
    visit(file.program);
    return best;
}

function signaturesForCall(
    project: ProjectIndex,
    file: FileDeclarations,
    call: CallSite,
    offset: number,
): DeclInfo[] {
    const ctx = resolverFor(project, file);

    if (call.newType) {
        const classInfo = findClass(ctx, call.newType.name);
        if (classInfo) {
            const constructors = classInfo.members.get("_init_") ?? [];
            if (constructors.length > 0) return constructors;
            return [
                {
                    ...classInfo.decl,
                    params: [],
                    detail: `${classInfo.name}()`,
                    kind: "constructor",
                },
            ];
        }
        return [];
    }

    return callCandidates(ctx, call.callee, offset);
}

/** Number of top-level commas between the opening paren and the cursor. */
function countArguments(file: FileDeclarations, openParenEnd: number, offset: number): number {
    let depth = 0;
    let commas = 0;
    for (const token of file.tokens) {
        if (token.start < openParenEnd) continue;
        if (token.start > offset) break;
        switch (token.kind) {
            case TokenKind.LParen:
            case TokenKind.LBracket:
            case TokenKind.LBrace:
                depth++;
                break;
            case TokenKind.RParen:
            case TokenKind.RBracket:
            case TokenKind.RBrace:
                depth--;
                break;
            case TokenKind.Comma:
                if (depth === 1) commas++;
                break;
            default:
                break;
        }
    }
    return commas;
}

export { typeRefToString };
