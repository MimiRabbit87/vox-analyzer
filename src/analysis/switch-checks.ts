import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { FileDeclarations, typeRefToString } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { lex } from "../lexer/lexer";
import { TokenKind } from "../lexer/token";
import { SwitchCase, SwitchStatement, walkAst } from "../parser/ast";
import { resolverFor, typeOfExpression } from "./resolve";
import { toRange } from "./diagnostics";

/**
 * Scalar types. In the generated C++, a switch lowers to
 * `vox_switch_val == case_value`, and a scalar can only be compared with
 * another scalar there: a `string` literal becomes a `const char*` and an
 * object needs an `operator==`, both of which fail to compile.
 */
const SCALAR = new Set([
    "int",
    "int8",
    "int16",
    "int32",
    "int64",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "byte",
    "float",
    "double",
    "char",
    "bool",
]);

/** Built-in containers have no `operator==` either. */
const CONTAINER = /^(?:List|FinalList|Dict|FinalDict|tuple)\b/;

/** Token signature of a snippet, plus whether it contains a call. */
interface TokenKey {
    key: string;
    /** A call may return a different value every time it is evaluated. */
    hasCall: boolean;
}

type GuardInfo =
    | { kind: "none" }
    | { kind: "known"; key: string }
    /** A guard that calls something cannot be compared safely. */
    | { kind: "impure" };

/**
 * Switch checks. Vox lowers a switch into an independent `if / else if` chain
 * (no fallthrough), which gives two things to look for:
 *
 * - a `case` that can never run because an earlier case already matches the
 *   same value (with no guard, or with the same guard);
 * - more than one `default` — the lowering keeps only the last one, so every
 *   earlier default body is silently dropped;
 * - a case value the compiler cannot compare with the switch expression
 *   (`int == "text"`, `int == new Foo()`), which fails in the generated C++;
 * - a switch on a `void` expression, which cannot be stored in a variable.
 */
export function switchDiagnostics(
    project: ProjectIndex,
    file: FileDeclarations,
): Diagnostic[] {
    const ctx = resolverFor(project, file);
    const diagnostics: Diagnostic[] = [];
    const text = file.index.text;

    const report = (
        start: number,
        end: number,
        message: string,
        severity: DiagnosticSeverity,
    ): void => {
        diagnostics.push({
            severity,
            range: toRange(file.index, start, end),
            message,
            source: "vox",
        });
    };

    const tokenKey = (source: string): TokenKey | undefined => {
        const tokens = lex(source).tokens;
        if (tokens.length === 0) return undefined;
        return {
            key: tokens.map((token) => `${token.kind}:${token.value}`).join(" "),
            hasCall: tokens.some((token) => token.kind === TokenKind.LParen),
        };
    };

    /** Case values are compared syntactically: same tokens, same value. */
    const valueKey = (caseNode: SwitchCase): TokenKey | undefined => {
        if (!caseNode.value) return undefined;
        return tokenKey(text.slice(caseNode.value.start, caseNode.value.end));
    };

    /** `when` guard text, including a bare type guard such as `when int`. */
    const guardInfo = (caseNode: SwitchCase): GuardInfo => {
        const parts: string[] = [];
        if (caseNode.typeGuard) parts.push(typeRefToString(caseNode.typeGuard));
        if (caseNode.guard) parts.push(text.slice(caseNode.guard.start, caseNode.guard.end));
        if (parts.length === 0) return { kind: "none" };
        const tokens = tokenKey(parts.join(" && "));
        if (!tokens) return { kind: "none" };
        return tokens.hasCall ? { kind: "impure" } : { kind: "known", key: tokens.key };
    };

    const switchType = (node: SwitchStatement): string | undefined => {
        const typeName = typeOfExpression(ctx, node.expression, node.expression.start).typeName;
        if (!typeName) return undefined;
        return typeName.replace(/\?+$/, "");
    };

    /** Reports a case value whose C++ comparison with the switch cannot compile. */
    const checkComparable = (node: SwitchStatement, caseNode: SwitchCase): void => {
        if (!caseNode.value) return;

        const info = typeOfExpression(ctx, caseNode.value, caseNode.value.start);
        const actual = info.typeName?.replace(/\?+$/, "");
        if (actual === "void") {
            report(
                caseNode.value.start,
                caseNode.value.end,
                "case expression must have a value, but it is 'void'",
                DiagnosticSeverity.Error,
            );
            return;
        }

        const expected = switchType(node);
        if (!expected || !SCALAR.has(expected)) return;
        if (!actual) return;

        const objectLike = info.classInfo !== undefined || CONTAINER.test(actual);
        if (actual !== "string" && !objectLike) return;

        report(
            caseNode.value.start,
            caseNode.value.end,
            `cannot compare a '${actual}' case value with the switch expression of type '${expected}'`,
            DiagnosticSeverity.Error,
        );
    };

    function checkSwitch(node: SwitchStatement): void {
        // The lowering stores the switch value in `auto _vox_switch_val`, which
        // cannot hold `void`.
        if (switchType(node) === "void") {
            report(
                node.expression.start,
                node.expression.end,
                "switch expression must have a value, but it is 'void'",
                DiagnosticSeverity.Error,
            );
        }

        const seen = new Map<string, { unconditional: boolean; guards: Set<string> }>();

        // The lowering keeps the *last* `default` and drops every earlier one,
        // so only the earlier defaults are dead.
        let lastDefault = -1;
        node.cases.forEach((caseNode, index) => {
            if (caseNode.isDefault) lastDefault = index;
        });

        for (let index = 0; index < node.cases.length; index++) {
            const caseNode = node.cases[index];
            if (caseNode.isDefault) {
                if (index !== lastDefault) {
                    report(
                        caseNode.start,
                        caseNode.start + "default".length,
                        "duplicate 'default': only the last one in a switch is used",
                        DiagnosticSeverity.Warning,
                    );
                }
                continue;
            }

            checkComparable(node, caseNode);

            const value = valueKey(caseNode);
            const guard = guardInfo(caseNode);
            // A call in the label makes "already matched" impossible to prove.
            if (!value || value.hasCall || guard.kind === "impure") continue;

            const entry = seen.get(value.key);
            if (
                entry &&
                (entry.unconditional || (guard.kind === "known" && entry.guards.has(guard.key)))
            ) {
                report(
                    caseNode.value!.start,
                    caseNode.value!.end,
                    entry.unconditional
                        ? "unreachable case: an earlier case already matches every value this one matches"
                        : "unreachable case: the same case with the same 'when' guard appears above",
                    DiagnosticSeverity.Warning,
                );
            }

            if (!entry) {
                seen.set(value.key, {
                    unconditional: guard.kind === "none",
                    guards: guard.kind === "known" ? new Set([guard.key]) : new Set(),
                });
            } else if (guard.kind === "none") {
                entry.unconditional = true;
            } else if (guard.kind === "known") {
                entry.guards.add(guard.key);
            }
        }
    }

    walkAst(file.program, (node) => {
        if (node.kind === "switch") checkSwitch(node);
    });

    return diagnostics;
}
