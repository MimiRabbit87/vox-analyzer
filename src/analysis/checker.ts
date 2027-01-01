import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ProjectIndex, isImportAll } from "../index/project";
import {
    callCandidates,
    findClass,
    membersOfClass,
    moduleAlias,
    resolveName,
    resolverFor,
    typeOfExpression,
} from "../analysis/resolve";
import { toRange } from "./diagnostics";
import { AstNode, Expression, TypeRef, walkAst } from "../parser/ast";
import { BUILTIN_EXCEPTIONS } from "./builtins";
import { declarationDiagnostics } from "./declaration-checks";
import { constDiagnostics } from "./const-checks";
import { appendDiagnostics } from "./append-checks";
import { compareTypeNames, typeDiagnostics } from "./type-checks";
import { inheritanceDiagnostics } from "./inheritance-checks";
import { memberDiagnostics } from "./member-checks";
import { unusedDiagnostics } from "./unused-checks";
import { switchDiagnostics } from "./switch-checks";
import { modernDiagnostics } from "./modern-checks";
import { builtinContainerName, isBuiltinMethod } from "./builtin-members";

export interface CheckOptions {
    maxDiagnostics?: number;
}

/** Members the compiler synthesises on every class instance. */
const SYNTHESIZED_MEMBERS = new Set(["vox_type_name", "vox_is_type", "toString", "_init_", "_del_"]);

/** Types that never need a declaration. */
const PRIMITIVE_TYPE_NAMES = new Set([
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
    "string",
    "bool",
    "char",
    "any",
]);

/** Built-in generic containers: `List<T>`, `Dict<K, V>`, `tuple[A, B]`. */
const BUILTIN_GENERIC_NAMES = new Set(["List", "Dict", "FinalList", "FinalDict", "tuple", "Set", "Reactive", "Task", "Tuple"]);

/** How many type arguments each built-in container takes. */
const GENERIC_ARITY: Record<string, number> = {
    List: 1,
    FinalList: 1,
    Dict: 2,
    FinalDict: 2,
};

/**
 * Semantic diagnostics that can be produced without a full type checker:
 * unknown names, unknown members on known types, and call arity mismatches.
 * Deliberately conservative: anything whose type is not confidently known is
 * skipped rather than guessed at.
 */
export function semanticDiagnostics(
    project: ProjectIndex,
    file: FileDeclarations,
    options: CheckOptions = {},
): Diagnostic[] {
    const ctx = resolverFor(project, file);
    // A broken import would turn every imported name into a false positive.
    if (ctx.imports.errors.length > 0) return [];

    const diagnostics: Diagnostic[] = [];
    const max = options.maxDiagnostics ?? 200;

    const report = (
        start: number,
        end: number,
        message: string,
        severity: DiagnosticSeverity = DiagnosticSeverity.Error,
    ): void => {
        if (diagnostics.length >= max) return;
        diagnostics.push({
            severity,
            range: toRange(file.index, start, end),
            message,
            source: "vox",
        });
    };

    const hasEnumMember = (name: string): boolean => {
        for (const enumInfo of file.enums.values()) {
            if (enumInfo.members.has(name)) return true;
        }
        for (const module of ctx.imports.flatModules) {
            if (module.file?.enums.values()) {
                for (const enumInfo of module.file.enums.values()) {
                    if (enumInfo.members.has(name)) return true;
                }
            }
        }
        return false;
    };

    /** Generic parameters (`T`, `U`, ...) visible at a node. */
    const templateParamsAt = (node: AstNode): Set<string> => {
        const params = new Set<string>();
        let current: AstNode | undefined = node;
        while (current) {
            if (
                (current.kind === "class" || current.kind === "function" || current.kind === "constructor") &&
                current.typeParams
            ) {
                for (const param of current.typeParams) params.add(param);
            }
            current = current.parent;
        }
        return params;
    };

    /** Enums usable as types: this file, flat imports and `alias.Enum`. */
    const enumExists = (name: string): boolean => {
        if (name.includes(".")) {
            const [alias, ...rest] = name.split(".");
            const module = moduleAlias(ctx, alias);
            return module?.file?.enums.has(rest.join(".")) ?? false;
        }
        if (ctx.file.enums.has(name)) return true;
        for (const module of ctx.imports.flatModules) {
            if (module.file?.enums.has(name)) return true;
        }
        return false;
    };

    const typeExists = (name: string): boolean => {
        if (!name) return true;
        if (PRIMITIVE_TYPE_NAMES.has(name) || BUILTIN_GENERIC_NAMES.has(name)) return true;
        if (BUILTIN_EXCEPTIONS.has(name)) return true;
        if (name === "self" || name === "void") return true;
        if (findClass(ctx, name)) return true;
        return enumExists(name);
    };

    /** Reports types that cannot be resolved: `Playr p = ...`, `T x` outside a template. */
    const checkType = (type: TypeRef | undefined, owner: AstNode): void => {
        if (!type) return;
        const expectedArgs = GENERIC_ARITY[type.name];
        if (expectedArgs !== undefined && type.args.length !== expectedArgs) {
            report(
                type.start,
                type.end,
                `'${type.name}' expects ${expectedArgs} type argument(s), but got ${type.args.length}`,
            );
        }
        if (!templateParamsAt(owner).has(type.name) && !typeExists(type.name)) {
            const token = type.segmentTokens[0];
            report(
                token?.start ?? type.start,
                token?.end ?? type.end,
                `unknown type '${type.name}'`,
            );
        }
        for (const argument of type.args) checkType(argument, owner);
    };

    walkAst(file.program, (node) => {
        if (node.kind === "identifier") {
            const name = node.name;
            // Member names are checked through their MemberAccess node.
            if (node.parent?.kind === "memberAccess" && node.parent.memberToken.start === node.nameToken.start) {
                return;
            }
            if (BUILTIN_EXCEPTIONS.has(name)) return;
            // 2.2.0 compile-time intrinsic: `isHasAttr(obj, "name")`.
            if (name === "isHasAttr") return;
            const resolved = resolveName(ctx, name, node.start, node.parent);
            if (
                !resolved &&
                !hasEnumMember(name) &&
                !SYNTHESIZED_MEMBERS.has(name) &&
                !templateParamsAt(node).has(name)
            ) {
                report(node.start, node.end, `name '${name}' is not defined`);
            }
            return;
        }

        if (node.kind === "memberAccess") {
            // `other` only exists in an `Append class` block; that is reported
            // separately, so its members are not worth a second error.
            if (node.object.kind === "other" && !insideAppendBlock(node)) return;
            const objectType = typeOfExpression(ctx, node.object, node.start);
            if (objectType.classInfo) {
                const members = membersOfClass(ctx, objectType.classInfo, node.member);
                if (members.length === 0 && !SYNTHESIZED_MEMBERS.has(node.member)) {
                    report(
                        node.memberToken.start,
                        node.memberToken.end,
                        `class '${objectType.classInfo.name}' has no member '${node.member}'`,
                    );
                }
            } else if (objectType.module?.file) {
                const moduleFile = objectType.module.file;
                const known =
                    moduleFile.topLevel.has(node.member) ||
                    moduleFile.classes.has(node.member) ||
                    moduleFile.enums.has(node.member);
                if (!known) {
                    report(
                        node.memberToken.start,
                        node.memberToken.end,
                        `module '${objectType.module.id}' has no member '${node.member}'`,
                    );
                }
            } else {
                const container = builtinContainerName(objectType.typeName);
                if (container && !isBuiltinMethod(objectType.typeName, node.member)) {
                    report(
                        node.memberToken.start,
                        node.memberToken.end,
                        `type '${container}' has no member '${node.member}'`,
                    );
                }
            }
            return;
        }

        if (node.kind === "call") {
            checkCall(ctx, node, report);
            return;
        }

        if (node.kind === "raise") {
            checkRaise(ctx, node, report);
            return;
        }

        if (node.kind === "variable" || node.kind === "field") {
            checkType(node.type, node);
            return;
        }

        if (node.kind === "param") {
            checkType(node.type, node);
            return;
        }

        if (node.kind === "function" || node.kind === "constructor") {
            checkType(node.returnType, node);
            return;
        }

        if (node.kind === "class") {
            for (const base of node.bases) checkType(base, node);
            return;
        }

        if (node.kind === "cast") {
            checkType(node.type, node);
            return;
        }

        if (node.kind === "new") {
            checkType(node.type, node);
            // `new` only takes a class name: `new List<int>()` and `new int()`
            // are rejected by the compiler (containers are made with `[]`/`{}`).
            if (PRIMITIVE_TYPE_NAMES.has(node.type.name) || BUILTIN_GENERIC_NAMES.has(node.type.name)) {
                const what = PRIMITIVE_TYPE_NAMES.has(node.type.name) ? "a primitive type" : "a built-in container";
                report(
                    node.type.start,
                    node.type.end,
                    `'new' expects a class name, but '${node.type.name}' is ${what}`,
                );
                return;
            }
            const classInfo = findClass(ctx, node.type.name);
            if (!classInfo) return;
            if (classInfo.decl.isAbstract) {
                report(node.start, node.end, `cannot instantiate abstract class '${classInfo.name}'`);
                return;
            }
            const constructors = classInfo.members.get("_init_") ?? [];
            if (constructors.length === 0) {
                if (node.args.length > 0) {
                    report(
                        node.start,
                        node.end,
                        `class '${classInfo.name}' has no constructor taking ${node.args.length} argument(s)`,
                    );
                }
                return;
            }
            if (!arityMatches(constructors, node.args.length)) {
                report(node.start, node.end, arityMessage(classInfo.name, constructors, node.args.length));
                return;
            }
            const judged = judgeCall(ctx, classInfo.name, constructors, node.args);
            if (judged.message) report(node.start, node.end, judged.message);
        }
    });

    // --- unused imports -----------------------------------------------------
    if (!isVendorFile(project, file.path)) {
        const used = usedNames(file);
        for (const using of file.using) {
            const module = project.resolveUsing(file, using);
            // Unresolved imports are reported separately.
            if (!module) continue;
            // Every top-level Vox program must write `using Code;` (the compiler
            // enforces it) and the compiler never warns about imports, so the
            // mandatory standard-library import is not reported as unused.
            if (using.path.length === 1 && using.path[0] === "Code") continue;
            if (using.from) {
                // `from X using *` imports every public symbol; a named import is
                // used when any of the selected names is referenced.
                const label = using.rawPath ?? using.path.join(".");
                const provided = using.importAll
                    ? module.file
                        ? [
                              ...module.file.topLevel.keys(),
                              ...module.file.classes.keys(),
                              ...module.file.enums.keys(),
                          ]
                        : []
                    : (using.names ?? []);
                if (provided.length > 0 && provided.some((name) => used.names.has(name))) continue;
                if (provided.length === 0) continue;
                report(using.start, using.end, `unused import '${label}'`, DiagnosticSeverity.Warning);
                continue;
            }
            if (isImportAll(using)) {
                if (!module.file) continue;
                const provided = [
                    ...module.file.topLevel.keys(),
                    ...module.file.classes.keys(),
                    ...module.file.enums.keys(),
                ];
                if (provided.length === 0) continue;
                if (provided.some((name) => used.names.has(name))) continue;
            } else {
                // `using voxPathFor;` pulls in a C++ header for code generation,
                // not Vox symbols — it is never "unused". The compiler does not
                // warn about unused imports at all; this check is LSP-only.
                if (!module.file) continue;
                const alias = using.alias ?? using.path[using.path.length - 1];
                if (!alias) continue;
                if (used.names.has(alias) || used.qualifiers.has(alias)) continue;
            }
            report(
                using.start,
                using.end,
                `unused import '${using.path.join(".")}'`,
                DiagnosticSeverity.Warning,
            );
        }
    }

    // --- duplicate declarations, writes to const -----------------------------
    diagnostics.push(...declarationDiagnostics(file));
    // --- return / initializer types ------------------------------------------
    diagnostics.push(...typeDiagnostics(project, file));
    // --- override and access modifiers ---------------------------------------
    diagnostics.push(...inheritanceDiagnostics(project, file));
    // --- static/instance scope, `self`, `super`, reserved names --------------
    diagnostics.push(...memberDiagnostics(project, file));
    // --- `const` variables, objects and methods ------------------------------
    diagnostics.push(...constDiagnostics(project, file));
    // --- `Append class` restrictions ----------------------------------------
    diagnostics.push(...appendDiagnostics(project, file));
    // --- unused locals --------------------------------------------------------
    diagnostics.push(...unusedDiagnostics(project, file));
    // --- switch case labels ---------------------------------------------------
    diagnostics.push(...switchDiagnostics(project, file));
    // --- Vox 2.2.0–2.4.1 rules (async, accessors, friend, magic methods) ------
    diagnostics.push(...modernDiagnostics(project, file));

    return diagnostics;
}

/** True when the innermost enclosing class is an `Append class` block. */
function insideAppendBlock(node: AstNode): boolean {
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "class") return current.isAppend;
    }
    return false;
}

/** Names and module aliases mentioned anywhere in a file. */
function usedNames(file: FileDeclarations): { names: Set<string>; qualifiers: Set<string> } {
    const names = new Set<string>();
    const qualifiers = new Set<string>();
    const noteType = (type: TypeRef | undefined): void => {
        if (!type) return;
        if (type.segments.length > 1) qualifiers.add(type.segments[0]);
        else names.add(type.name);
        for (const argument of type.args) noteType(argument);
    };

    walkAst(file.program, (node) => {
        switch (node.kind) {
            case "identifier":
                names.add(node.name);
                break;
            case "memberAccess":
                if (node.object.kind === "identifier") qualifiers.add(node.object.name);
                break;
            case "variable":
            case "field":
            case "param":
                noteType(node.type);
                break;
            case "function":
            case "constructor":
                noteType(node.returnType);
                break;
            case "cast":
            case "new":
                noteType(node.type);
                break;
            case "class":
                for (const base of node.bases) noteType(base);
                // `Append class Player` extends an imported class, so the name
                // is a real use of whatever import brings `Player` in.
                if (node.isAppend) names.add(node.name);
                break;
            default:
                break;
        }
    });
    return { names, qualifiers };
}

/** True for files inside the compiler install (standard library, headers). */
function isVendorFile(project: ProjectIndex, filePath: string): boolean {
    const isInside = (root: string | undefined): boolean => {
        if (!root) return false;
        const relative = relativePath(root, filePath);
        return relative.length > 0 && !relative.startsWith("..") && !relative.includes(":");
    };
    return isInside(project.stdlibRoot) || isInside(project.compilerRoot);
}

function relativePath(from: string, to: string): string {
    return to.startsWith(from) ? to.slice(from.length).replace(/^[\\/]+/, "") : "..";
}

type Report = (start: number, end: number, message: string) => void;

/** A call whose arguments were checked against the candidates that accept them. */
function checkCall(
    ctx: ReturnType<typeof resolverFor>,
    node: Extract<AstNode, { kind: "call" }>,
    report: Report,
): void {
    const callee = node.callee;
    const candidates = callCandidates(ctx, callee, node.start);
    if (candidates.length === 0) {
        if (callee.kind !== "identifier" && callee.kind !== "memberAccess") {
            const typeName = typeOfExpression(ctx, callee, node.start).typeName;
            if (isNonCallableTypeName(typeName)) {
                report(node.start, node.end, `cannot call a value of type '${typeName}'`);
            }
        }
        return;
    }
    const functions = candidates.filter((candidate) => candidate.params !== undefined);
    if (functions.length === 0) return;
    if (!arityMatches(functions, node.args.length)) {
        report(node.start, node.end, arityMessage(callName(callee), functions, node.args.length));
        return;
    }

    const judged = judgeCall(ctx, callName(callee), functions, node.args);
    if (judged.message) report(node.start, node.end, judged.message);
}

/** Types produced by expressions that can never be called with `()`. */
const NON_CALLABLE_TYPES = new Set([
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
    "string",
    "bool",
    "char",
    "void",
]);

function isNonCallableTypeName(typeName: string | undefined): boolean {
    if (!typeName) return false;
    const cleaned = typeName.replace(/\?+$/, "");
    if (cleaned.endsWith("[]")) return true;
    if (cleaned.startsWith("tuple[")) return true;
    const open = cleaned.indexOf("<");
    if (open > 0) {
        // `void(Window)` function types are rendered as `void<Window>`;
        // they are callable and must not be mistaken for a built-in container.
        const base = cleaned.slice(0, open).trim();
        return base === "List" || base === "FinalList" || base === "Dict" || base === "FinalDict";
    }
    return NON_CALLABLE_TYPES.has(cleaned);
}

function callName(callee: Expression): string {
    if (callee.kind === "identifier") return callee.name;
    if (callee.kind === "memberAccess") return callee.member;
    return "function";
}

/**
 * `raise` only accepts a constructor of a known exception type: the compiler
 * rejects `raise e`, `raise msg` and `raise SomeClass()` alike.
 */
function checkRaise(
    ctx: ReturnType<typeof resolverFor>,
    node: Extract<AstNode, { kind: "raise" }>,
    report: Report,
): void {
    const target = node.expression;
    if (target.kind === "call") {
        const callee = target.callee;
        const name =
            callee.kind === "identifier" ? callee.name : callee.kind === "memberAccess" ? callee.member : undefined;
        if (!name) return;
        if (isExceptionType(ctx, name)) return;
        const classInfo = findClass(ctx, name);
        const resolved =
            callee.kind === "identifier" ? resolveName(ctx, name, callee.start, callee.parent) : undefined;
        // An unresolved name is reported by the unknown-name check instead.
        if (!classInfo && !resolved) return;
        // A class with a base the analyzer cannot see may well be an exception.
        if (classInfo && classInfo.bases.some((base) => !BUILTIN_EXCEPTIONS.has(base) && !findClass(ctx, base))) {
            return;
        }
        if (!classInfo) return;
        report(callee.start, callee.end, `'${name}' is not a known exception type`);
        return;
    }

    if (target.kind === "identifier" && BUILTIN_EXCEPTIONS.has(target.name)) {
        report(target.start, target.end, `raise expects a constructor call, e.g. raise ${target.name}("...")`);
        return;
    }
    if (target.kind === "identifier") {
        report(target.start, target.end, `'${target.name}' is not a known exception type`);
        return;
    }
    report(node.start, node.end, 'raise expects an exception constructor, e.g. raise ValueException("...")');
}

/** A builtin exception, or a class that derives from one. */
function isExceptionType(ctx: ReturnType<typeof resolverFor>, name: string): boolean {
    if (BUILTIN_EXCEPTIONS.has(name)) return true;
    return derivesFromBuiltinException(ctx, name, new Set<string>());
}

function derivesFromBuiltinException(
    ctx: ReturnType<typeof resolverFor>,
    name: string,
    seen: Set<string>,
): boolean {
    if (seen.has(name)) return false;
    seen.add(name);
    const classInfo = findClass(ctx, name);
    if (!classInfo) return false;
    for (const base of classInfo.bases) {
        if (BUILTIN_EXCEPTIONS.has(base)) return true;
        if (derivesFromBuiltinException(ctx, base, seen)) return true;
    }
    return false;
}

/** `undefined` for `mismatch` means "not sure enough to complain". */
interface CallJudgment {
    message?: string;
    /** True when no candidate could be ruled out. */
    uncertain?: boolean;
}

/**
 * Checks the arguments of a call against every overload. A call is accepted as
 * soon as one candidate fits; a single candidate reports the concrete problem,
 * several candidates only report when all of them were ruled out.
 */
function judgeCall(
    ctx: ReturnType<typeof resolverFor>,
    name: string,
    candidates: { params?: import("../index/declarations").ParamInfo[] }[],
    args: import("../parser/ast").Argument[],
): CallJudgment {
    let specific: string | undefined;
    let uncertain = false;
    for (const candidate of candidates) {
        const outcome = judgeCandidate(ctx, name, candidate.params ?? [], args);
        if (outcome === "ok") return {};
        if (outcome === "unknown") {
            uncertain = true;
            continue;
        }
        specific ??= outcome.message;
    }
    if (uncertain || !specific) return { uncertain: true };
    if (candidates.length === 1) return { message: specific };
    return { message: `no overload of '${name}' matches the supplied arguments` };
}

/** One candidate: `ok`, `unknown`, or the message that rules it out. */
function judgeCandidate(
    ctx: ReturnType<typeof resolverFor>,
    name: string,
    params: import("../index/declarations").ParamInfo[],
    args: import("../parser/ast").Argument[],
): "ok" | "unknown" | { message: string } {
    const used = new Set<number>();

    for (const arg of args) {
        if (!arg.name) continue;
        const index = params.findIndex((param) => !param.isRest && param.name === arg.name);
        if (index < 0) return { message: `'${name}' has no parameter named '${arg.name}'` };
        if (used.has(index)) return { message: `'${name}' parameter '${arg.name}' is given twice` };
        used.add(index);
        const verdict = judgeArgument(ctx, name, params[index], arg, index + 1);
        if (verdict === "ok") continue;
        if (verdict === "unknown") return "unknown";
        return verdict;
    }

    let next = 0;
    for (const arg of args) {
        if (arg.name) continue;
        while (used.has(next)) next++;
        const last = params[params.length - 1];
        const param = next < params.length ? params[next] : last?.isRest ? last : undefined;
        // Too many positional arguments is an arity problem, already reported.
        if (!param) return "unknown";
        next++;
        const verdict = judgeArgument(ctx, name, param, arg, next);
        if (verdict === "ok") continue;
        if (verdict === "unknown") return "unknown";
        return verdict;
    }

    return "ok";
}

function judgeArgument(
    ctx: ReturnType<typeof resolverFor>,
    name: string,
    param: import("../index/declarations").ParamInfo,
    arg: import("../parser/ast").Argument,
    position: number,
): "ok" | "unknown" | { message: string } {
    // `ref` arguments are lvalues; matching those is the compiler's job.
    if (param.isRef || arg.isRef || param.isNamedOnly) return "unknown";
    // A `*string` parameter stringifies whatever it is given (`Debug.log(1)`).
    if (param.isRest && param.typeName.replace(/\?+$/, "") === "string") return "ok";
    // Cheap accept: nothing to infer when the parameter takes anything.
    const expected = param.typeName.replace(/\?+$/, "");
    if (expected === "any" || expected === "self" || /^[A-Z]$/.test(expected)) return "ok";
    const actual = knownType(ctx, arg.value);
    if (!actual) return "unknown";
    const verdict = compareTypeNames(ctx, param.typeName, actual);
    if (verdict === "ok") return "ok";
    if (verdict === "unknown") return "unknown";
    if (arg.name) {
        return { message: `'${name}' argument '${param.name}' must be '${param.typeName}', not '${actual}'` };
    }
    return {
        message: `'${name}' argument ${position} ('${param.name}') must be '${param.typeName}', not '${actual}'`,
    };
}

/** The type of an expression, only for shapes whose type is known directly. */
function knownType(ctx: ReturnType<typeof resolverFor>, node: Expression): string | undefined {
    switch (node.kind) {
        case "literal":
        case "new":
        case "cast":
        case "identifier":
        case "call":
            return typeOfExpression(ctx, node, node.start).typeName;
        default:
            return undefined;
    }
}

interface ArityInfo {
    required: number;
    maximum: number;
}

function arityOf(candidate: { params?: import("../index/declarations").ParamInfo[] }): ArityInfo {
    const params = candidate.params ?? [];
    let required = 0;
    let hasRest = false;
    for (const param of params) {
        if (param.isRest) {
            hasRest = true;
            continue;
        }
        if (!param.defaultValue) required++;
    }
    return { required, maximum: hasRest ? Number.POSITIVE_INFINITY : params.length };
}

function arityMatches(
    candidates: { params?: import("../index/declarations").ParamInfo[] }[],
    argumentCount: number,
): boolean {
    for (const candidate of candidates) {
        const { required, maximum } = arityOf(candidate);
        if (argumentCount >= required && argumentCount <= maximum) return true;
    }
    return false;
}

function arityMessage(
    name: string,
    candidates: { params?: import("../index/declarations").ParamInfo[] }[],
    argumentCount: number,
): string {
    if (candidates.length === 1) {
        const { required, maximum } = arityOf(candidates[0]);
        if (maximum === Number.POSITIVE_INFINITY) {
            return `'${name}' expects at least ${required} argument(s), but got ${argumentCount}`;
        }
        if (required === maximum) {
            return `'${name}' expects ${required} argument(s), but got ${argumentCount}`;
        }
        return `'${name}' expects ${required} to ${maximum} argument(s), but got ${argumentCount}`;
    }
    return `no overload of '${name}' accepts ${argumentCount} argument(s)`;
}
