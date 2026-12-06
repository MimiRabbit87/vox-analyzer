import { InlayHint, InlayHintKind, Range } from "vscode-languageserver";
import { Argument, AstNode, Expression, forEachChild } from "../parser/ast";
import { DeclInfo, FileDeclarations, ParamInfo } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { callCandidates, findClass, resolverFor } from "../analysis/resolve";

export interface InlayHintOptions {
    /** Show `name:` before positional call arguments (default on). */
    parameterNames?: boolean;
}

/**
 * Inlay hints for the requested range.
 *
 * Vox declarations always spell out types, so there is nothing to infer for
 * variables; the useful hint is the *parameter name* at call sites, which is
 * what makes calls like `Debug.log(value, 2, true)` readable.
 */
export function inlayHints(
    project: ProjectIndex,
    file: FileDeclarations,
    range: Range,
    options: InlayHintOptions = {},
): InlayHint[] {
    if (options.parameterNames === false) return [];
    // Call resolution on a broken tree guesses badly; stay quiet instead.
    if (file.errors.length > 0) return [];

    const from = file.index.offsetAt(range.start.line, range.start.character);
    const to = file.index.offsetAt(range.end.line, range.end.character);
    const ctx = resolverFor(project, file);
    const hints: InlayHint[] = [];

    const emit = (args: readonly Argument[], params: readonly ParamInfo[] | undefined): void => {
        if (!params || params.length === 0) return;
        for (let index = 0; index < args.length; index++) {
            const argument = args[index];
            // `sep = " "` already names the parameter.
            if (argument.name) continue;
            const param = parameterFor(params, index);
            if (!param) continue;
            // A rest parameter names the whole tail, not each argument.
            if (param.isRest) continue;
            // `f(count)` where the parameter is also `count` adds nothing.
            if (isSameName(argument.value, param.name)) continue;
            if (argument.value.start < from || argument.value.start > to) continue;
            hints.push({
                position: file.index.positionAt(argument.value.start),
                label: `${param.name}:`,
                kind: InlayHintKind.Parameter,
                paddingRight: true,
            });
        }
    };

    const visit = (node: AstNode): void => {
        if (node.kind === "call") {
            const candidates = callCandidates(ctx, node.callee, node.callee.end);
            const decl = pickOverload(candidates, node.args.length);
            emit(node.args, decl?.params);
        } else if (node.kind === "new") {
            emit(node.args, constructorParams(project, file, node.type.name));
        }
        forEachChild(node, visit);
    };
    visit(file.program);

    return hints;
}

/** Parameters of `_init_`, or none when the class has no explicit constructor. */
function constructorParams(
    project: ProjectIndex,
    file: FileDeclarations,
    className: string,
): ParamInfo[] | undefined {
    const ctx = resolverFor(project, file);
    const classInfo = findClass(ctx, className);
    if (!classInfo) return undefined;
    return classInfo.members.get("_init_")?.[0]?.params;
}

/** Exact arity wins, otherwise the overload with the most parameters fits. */
function pickOverload(candidates: readonly DeclInfo[], argumentCount: number): DeclInfo | undefined {
    if (candidates.length === 0) return undefined;
    const exact = candidates.find((candidate) => !hasVariadic(candidate) && (candidate.params?.length ?? 0) === argumentCount);
    if (exact) return exact;
    const fitting = candidates.find((candidate) => hasVariadic(candidate) && (candidate.params?.length ?? 0) <= argumentCount);
    if (fitting) return fitting;
    const optional = candidates.find((candidate) => acceptsArity(candidate, argumentCount));
    return optional ?? candidates[0];
}

/** True when every parameter without a default is supplied. */
function acceptsArity(decl: DeclInfo, argumentCount: number): boolean {
    const params = decl.params ?? [];
    const required = params.filter((param) => !param.defaultValue && !param.isRest).length;
    return argumentCount >= required && argumentCount <= params.length;
}

function hasVariadic(decl: DeclInfo): boolean {
    return (decl.params ?? []).some((param) => param.isRest);
}

/** Variadic parameters swallow every remaining argument. */
function parameterFor(params: readonly ParamInfo[], index: number): ParamInfo | undefined {
    const last = params[params.length - 1];
    if (last?.isRest && index >= params.length - 1) return last;
    return params[index];
}

function isSameName(value: Expression, name: string): boolean {
    return value.kind === "identifier" && value.name === name;
}
