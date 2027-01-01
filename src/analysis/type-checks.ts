import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { FileDeclarations, typeRefToString } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, walkAst } from "../parser/ast";
import {
    ResolverContext,
    enclosingClass,
    findClass,
    isDerivedFrom,
    membersOfClass,
    nodeAt,
    resolveName,
    resolverFor,
    typeOfExpression,
} from "./resolve";
import { toRange } from "./diagnostics";

/** Numeric types, which Vox converts implicitly. */
const NUMERIC = new Set([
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
]);

/**
 * Type checks that stay on the safe side of a real type checker: they only look
 * at names whose type is *known*, and only when both sides are plain type names
 * (no generics, arrays or module paths). Everything else is skipped rather than
 * guessed at.
 */
export function typeDiagnostics(project: ProjectIndex, file: FileDeclarations): Diagnostic[] {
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

    /**
     * The type of an expression, but only when it is directly known. Binary,
     * ternary and unary expressions are skipped: the lightweight inference
     * reports the operand type there, not the result type.
     */
    const actualType = (node: AstNode | undefined): string | undefined => {
        if (!node) return undefined;
        switch (node.kind) {
            case "literal":
            case "new":
            case "cast":
            case "type":
            case "memberAccess":
            case "identifier":
            case "call":
                return typeOfExpression(ctx, node as never, node.start).typeName;
            default:
                return undefined;
        }
    };

    const isNullLiteral = (node: AstNode | undefined): boolean =>
        node?.kind === "literal" && node.literalKind === "null";

    const isTemplateParameterAt = (node: AstNode, name: string): boolean => {
        for (let current: AstNode | undefined = node; current; current = current.parent) {
            const params = (current as AstNode & { typeParams?: string[] }).typeParams;
            if (params?.includes(name)) return true;
        }
        return false;
    };

    const nullAssignmentProblem = (expected: string, node: AstNode): string | undefined => {
        const cleaned = expected.replace(/\?+$/, "");
        if (cleaned !== expected || cleaned === "any") return undefined;
        const base = cleaned.split("<")[0].trim();
        // Class/interface references can hold null in Vox 2.4.1.
        if (findClass(ctx, base)) return undefined;
        if (isTemplateParameterAt(node, expected)) {
            return `cannot assign 'null' to non-nullable type '${expected}'. Use '${expected}?' instead.`;
        }
        const primitiveLike =
            PRIMITIVE_NAMES.has(cleaned) ||
            cleaned.endsWith("[]") ||
            cleaned.startsWith("tuple[") ||
            base === "List" ||
            base === "FinalList" ||
            base === "Dict" ||
            base === "FinalDict";
        if (!primitiveLike) return undefined;
        return `cannot assign 'null' to non-nullable primitive type '${expected}'. Use '${expected}?' instead.`;
    };

    /**
     * Declared type of an assignment target, or `undefined` when it cannot be
     * known confidently (index expressions, `self`, const targets).
     */
    const lvalueType = (target: AstNode): string | undefined => {
        if (target.kind === "identifier") {
            const resolved = resolveName(ctx, target.name, target.start, nodeAt(file, target.start));
            const decl = resolved?.decl;
            if (!decl || decl.isConst) return undefined;
            return decl.typeName;
        }
        if (target.kind === "memberAccess") {
            const objectType = typeOfExpression(ctx, target.object, target.start);
            if (!objectType.classInfo) return undefined;
            const member = membersOfClass(ctx, objectType.classInfo, target.member)[0];
            if (!member || member.isConst) return undefined;
            return member.typeName;
        }
        return undefined;
    };

    walkAst(file.program, (node) => {
        if (node.kind === "if" || node.kind === "while") {
            const condition = node.condition;
            const actual = actualType(condition);
            // `if (maybe)` is a null check on a nullable value, not a type error.
            if (actual && !actual.endsWith("?") && compareTypes(ctx, "bool", actual) === "mismatch") {
                report(
                    { start: condition.start, end: condition.end },
                    `condition must be 'bool', but it is '${actual}'`,
                );
            }
            return;
        }

        // `weak` keeps no reference, so it only makes sense for class objects.
        if (node.kind === "field" && node.isWeak) {
            const typeName = node.type ? typeRefToString(node.type) : "";
            const base = typeName.replace(/\?+$/, "");
            if (PRIMITIVE_NAMES.has(base)) {
                report(
                    node.type ? { start: node.type.start, end: node.type.end } : node,
                    `'weak' expects a class type, but '${base}' is a primitive type`,
                );
            }
            return;
        }

        // Indexing: list/array indexes are integers, dict keys are strings and
        // tuple indexes must be literal integers.
        if (node.kind === "index") {
            checkIndex(ctx, node, report);
            return;
        }

        if (node.kind === "variable" && node.type) {
            const expected = typeRefToString(node.type);
            for (const declarator of node.declarators) {
                const initializer = declarator.initializer;
                if (!initializer) continue;
                if (isNullLiteral(initializer)) {
                    const problem = nullAssignmentProblem(expected, node);
                    if (problem) {
                        report(
                            { start: declarator.nameToken.start, end: declarator.nameToken.end },
                            problem,
                        );
                    }
                    continue;
                }
                const actual = actualType(initializer);
                if (!actual) continue;
                const problem = assignmentProblem(ctx, expected, actual);
                if (!problem) continue;
                report({ start: declarator.nameToken.start, end: declarator.nameToken.end }, problem);
            }
            return;
        }

        if (node.kind === "assignment" && node.operator === "=") {
            const expected = lvalueType(node.target);
            if (!expected) return;
            if (isNullLiteral(node.value)) {
                const problem = nullAssignmentProblem(expected, node);
                if (problem) report(node, problem);
                return;
            }
            const actual = actualType(node.value);
            if (!actual) return;
            const problem = assignmentProblem(ctx, expected, actual);
            if (problem) report(node, problem);
            return;
        }

        if (node.kind === "assignment" && node.operator !== "=") {
            const expected = lvalueType(node.target);
            if (!expected || !isBareName(expected)) return;
            const actual = actualType(node.value);
            if (!actual || !isBareName(actual)) return;
            // `s += c` builds a string; numeric operators need numeric operands.
            const ok =
                expected === "string"
                    ? actual === "string" || actual === "char"
                    : NUMERIC.has(expected) && NUMERIC.has(actual);
            if (ok) return;
            report(node, `invalid operands to '${node.operator}' ('${expected}' and '${actual}')`);
            return;
        }

        // A nullable value is fine to pass around, not to dereference. The
        // compiler itself generates an unchecked dereference, so this is a
        // warning rather than an error.
        if (node.kind === "memberAccess") {
            const nullable = nullableObject(ctx, node.object);
            if (!nullable) return;
            if (guardsName(node, nullable.name) || assignedNonNullBefore(ctx, node, nullable.name)) return;
            diagnostics.push({
                severity: DiagnosticSeverity.Warning,
                range: toRange(file.index, node.object.start, node.object.end),
                message: `'${nullable.name}' is '${nullable.typeName}' and may be null here`,
                source: "vox",
            });
            return;
        }

        if (node.kind === "function") {
            const returnType = node.returnType;
            if (!returnType || !node.body) return;
            let expected = typeRefToString(returnType);
            // In a generic class `self` is the bare class name, not the
            // instantiated `Class<T, ...>`; the compiler rejects returning an
            // instantiated object from such a method.
            if (expected === "self") {
                const owner = enclosingClass(file, node);
                if (owner) expected = owner.name;
            }

            walkAst(node.body, (child) => {
                if (child.kind !== "return") return;
                if (!child.expression) {
                    if (expected !== "void") {
                        report(child, `'${node.name}' must return a value of type '${expected}'`);
                    }
                    return;
                }
                if (expected === "void") {
                    report(child, `'${node.name}' returns nothing, but a value was given`);
                    return;
                }
                const actual = actualType(child.expression);
                if (!actual) return;
                if (compareTypes(ctx, expected, actual) !== "mismatch") return;
                report(child, `cannot return '${actual}' from '${node.name}', which returns '${expected}'`);
            });

            if (expected !== "void" && !isCopyConstructor(node) && !containsTry(node.body)) {
                if (!blockExits(node.body)) {
                    report(
                        { start: node.nameToken.start, end: node.nameToken.end },
                        `function '${node.name}' declared to return '${expected}' must return a value`,
                    );
                }
            }
        }
    });

    return diagnostics;
}

/** `ClassName(int value)` style constructors are exempt from the return check. */
function isCopyConstructor(node: { name: string }): boolean {
    return node.name === "_init_";
}

/** True when a statement always leaves the function (`return` or `raise`). */
function statementExits(statement: AstNode): boolean {
    switch (statement.kind) {
        case "return":
        case "raise":
            return true;
        case "block":
            return blockExits(statement);
        case "if":
            return statement.else !== undefined && statementExits(statement.then) && statementExits(statement.else);
        case "with":
            return blockExits(statement.body);
        default:
            // A `switch` that returns in every branch still does not count: the
            // compiler only accepts a `return`/`raise` that ends the path.
            return false;
    }
}

/** True when every path through the block returns or raises. */
function blockExits(block: { statements: AstNode[] }): boolean {
    for (const statement of block.statements) {
        if (statementExits(statement)) return true;
    }
    return false;
}

/**
 * `try`/`catch`/`finally` control flow is not modelled, so functions that use
 * it are left alone rather than guessed at.
 */
function containsTry(body: AstNode): boolean {
    let found = false;
    walkAst(body, (node) => {
        if (node.kind === "try") found = true;
    });
    return found;
}

/** A variable whose declared type ends in `?`. */
function nullableObject(
    ctx: ResolverContext,
    node: AstNode,
): { typeName: string; name: string } | undefined {
    if (node.kind !== "identifier") return undefined;
    const type = typeOfExpression(ctx, node, node.start);
    const typeName = type.typeName;
    if (!typeName?.endsWith("?")) return undefined;
    return { typeName, name: node.name };
}

/** True when a simple `name = <non-null>` earlier in the enclosing blocks applies. */
function assignedNonNullBefore(ctx: ResolverContext, node: AstNode, name: string): boolean {
    let state: boolean | undefined;
    let child: AstNode = node;
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "function" || current.kind === "constructor" || current.kind === "lambda") break;
        if (current.kind !== "block") {
            child = current;
            continue;
        }
        for (const statement of current.statements) {
            // Only statements that finish before the branch being looked at.
            if (statement.end > child.start) break;
            const next = nullStateAfter(ctx, statement, name);
            if (next !== undefined) state = next;
        }
        child = current;
    }
    return state === true;
}

/** `true` when the statement leaves `name` non-null, `false` when it may be null. */
function nullStateAfter(ctx: ResolverContext, statement: AstNode, name: string): boolean | undefined {
    if (statement.kind === "expressionStatement") {
        return nullStateAfter(ctx, statement.expression, name);
    }
    if (statement.kind === "variable") {
        for (const declarator of statement.declarators) {
            if (declarator.name !== name) continue;
            if (!declarator.initializer) {
                return statement.type ? !typeRefToString(statement.type).endsWith("?") : undefined;
            }
            return isNonNullValue(ctx, declarator.initializer);
        }
        return undefined;
    }
    if (
        statement.kind === "assignment" &&
        statement.operator === "=" &&
        statement.target.kind === "identifier" &&
        statement.target.name === name
    ) {
        return isNonNullValue(ctx, statement.value);
    }
    return undefined;
}

function isNonNullValue(ctx: ResolverContext, node: AstNode): boolean | undefined {
    if (node.kind === "literal") return node.literalKind !== "null";
    if (node.kind === "new") return true;
    if (node.kind !== "call" && node.kind !== "cast" && node.kind !== "identifier") return undefined;
    const typeName = typeOfExpression(ctx, node, node.start).typeName;
    if (!typeName) return undefined;
    return !typeName.endsWith("?");
}

/**
 * True when the code already checked `name` for null: an enclosing `if`/`while`
 * condition mentions it, or an earlier statement in the same block is an
 * `if (name == null) { return; }` style guard.
 *
 * Flow analysis proper would be needed to be precise; these two shapes cover
 * how the standard library and Vox code in general write null checks.
 */
function guardsName(node: AstNode, name: string): boolean {
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "function" || current.kind === "constructor") break;
        if (current.kind === "if" || current.kind === "while") {
            if (mentions(current.condition, name)) return true;
        }
        if (current.kind !== "block") continue;
        for (const statement of current.statements) {
            if (statement.start >= node.start) break;
            if (statement.kind !== "if") continue;
            if (!mentions(statement.condition, name)) continue;
            if (exits(statement.then)) return true;
        }
    }
    return false;
}

/** True when the statement always leaves the current function or loop. */
function exits(statement: AstNode): boolean {
    if (statement.kind === "return" || statement.kind === "raise") return true;
    if (statement.kind === "break" || statement.kind === "continue") return true;
    if (statement.kind !== "block") return false;
    let found = false;
    walkAst(statement, (child) => {
        if (found) return;
        if (child.kind === "return" || child.kind === "raise" || child.kind === "break" || child.kind === "continue") {
            found = true;
        }
    });
    return found;
}

function mentions(node: AstNode, name: string): boolean {
    let found = false;
    walkAst(node, (child) => {
        if (found) return;
        if (child.kind === "identifier" && child.name === name) found = true;
    });
    return found;
}

/** Types that can never be the target of a `weak` reference. */
const PRIMITIVE_NAMES = new Set([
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
    "any",
]);

/** Types a list/array index may have. */
const INTEGER_NAMES = new Set(["int", "int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "byte"]);

/** `xs[i]`, `d[key]` and `t[0]` have different index rules. */
function checkIndex(
    ctx: ResolverContext,
    node: Extract<AstNode, { kind: "index" }>,
    report: (node: { start: number; end: number }, message: string) => void,
): void {
    const objectType = typeOfExpression(ctx, node.object, node.start).typeName;
    if (!objectType) return;

    if (objectType.startsWith("tuple[") || objectType.startsWith("tuple<")) {
        const index = node.index;
        // `t[0]` is fine; a variable, call or non-integer literal is not.
        const literal = index.kind === "literal" && index.literalKind === "number";
        const clearlyNotConstant =
            index.kind === "identifier" ||
            index.kind === "call" ||
            index.kind === "memberAccess" ||
            (index.kind === "literal" && index.literalKind !== "number");
        if (clearlyNotConstant && !literal) {
            report(index, "tuple index must be a constant integer (^_^|||)");
        }
        return;
    }

    if (objectType.startsWith("Dict<string") || objectType.startsWith("FinalDict<string")) {
        const actual = knownIndexType(ctx, node.index);
        if (!actual || actual === "string") return;
        report(node.index, `dict key must be 'string', not '${actual}'`);
        return;
    }

    if (
        objectType.startsWith("List<") ||
        objectType.startsWith("FinalList<") ||
        objectType.endsWith("[]")
    ) {
        const actual = knownIndexType(ctx, node.index);
        if (!actual || INTEGER_NAMES.has(actual)) return;
        report(node.index, `list index must be an integer, not '${actual}'`);
    }
}

/** The type of an index expression, when it is directly known. */
function knownIndexType(ctx: ResolverContext, node: AstNode): string | undefined {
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

/** A parsed type: `List<int>` is `{ base: "List", args: [int] }`. */
interface TypeShape {
    base: string;
    args: TypeShape[];
}

/** Built-in containers, whose type arguments Vox keeps invariant. */
const CONTAINERS = new Set(["List", "FinalList", "Dict", "FinalDict", "tuple"]);

/** `Foo`, `int`, `string?`: a single name with no type arguments. */
function isBareName(typeName: string | undefined): boolean {
    const shape = typeName ? parseType(typeName) : undefined;
    return shape !== undefined && shape.args.length === 0;
}

/** The message for an initializer/assignment/return that cannot work, if any. */
function assignmentProblem(ctx: ResolverContext, expected: string, actual: string): string | undefined {
    if (compareTypes(ctx, expected, actual) !== "mismatch") return undefined;
    return `cannot assign '${actual}' to '${expected}'`;
}

type Verdict = "ok" | "mismatch" | "unknown";

/** Public entry point: can `actual` be used where `expected` is required? */
export function compareTypeNames(ctx: ResolverContext, expected: string, actual: string): Verdict {
    return compareTypes(ctx, expected, actual);
}

/**
 * Compares two rendered type names. `unknown` means "not sure enough to
 * complain": module-qualified names, unknown syntax, mismatched container
 * arity and `any`/template placeholders all land there.
 */
function compareTypes(ctx: ResolverContext, expected: string, actual: string): Verdict {
    const left = parseType(expected);
    const right = parseType(actual);
    if (!left || !right) return "unknown";
    return compareShapes(ctx, left, right);
}

/** `FinalList`/`FinalDict` are read-only views; they cannot become mutable again. */
const MUTABLE_OF: Record<string, string> = { FinalList: "List", FinalDict: "Dict" };

function compareShapes(ctx: ResolverContext, expected: TypeShape, actual: TypeShape): Verdict {
    if (expected.base !== actual.base) {
        // `List<int> x = finalList;` does not compile: FinalList has an
        // inaccessible List base in the generated C++.
        if (MUTABLE_OF[actual.base] === expected.base) return "mismatch";
        // `List<T>`/`FinalList<T>` and `List<int>`/`Dict<...>` pairs are left
        // alone: the compiler allows some of these conversions and the exact
        // rules are not worth guessing at.
        const expectedContainer = CONTAINERS.has(expected.base);
        const actualContainer = CONTAINERS.has(actual.base);
        if (expectedContainer && actualContainer) return "unknown";
        // A container cannot be assigned to an unrelated non-container type
        // (`int n = self._inner;`), unless the other side is `any`/`self`.
        if (expectedContainer || actualContainer) {
            return nameCompatible(ctx, expected.base, actual.base) ? "ok" : "mismatch";
        }
        return nameCompatible(ctx, expected.base, actual.base) ? "ok" : "mismatch";
    }
    // `List()` is a raw `List`, and the compiler does not infer its type
    // arguments from the target: assigning it to `List<int>`/`List<T>` is an
    // error. The same applies to raw user generic classes (`Box` vs `Box<int>`).
    if (expected.args.length !== actual.args.length) return "mismatch";
    if (!CONTAINERS.has(expected.base)) return "ok";
    let unknown = false;
    for (let i = 0; i < expected.args.length; i++) {
        const verdict = compareShapes(ctx, expected.args[i], actual.args[i]);
        if (verdict === "mismatch") return "mismatch";
        if (verdict === "unknown") unknown = true;
    }
    return unknown ? "unknown" : "ok";
}

/** Same name, an implicit conversion, or a class that derives from the expected one. */
function nameCompatible(ctx: ResolverContext, expected: string, actual: string): boolean {
    if (compatible(expected, actual)) return true;
    const expectedClass = findClass(ctx, expected);
    const actualClass = findClass(ctx, actual);
    if (!expectedClass || !actualClass) return false;
    return isDerivedFrom(ctx, actualClass.name, expectedClass.name);
}

/** Parses `Foo`, `int[]`, `List<Dict<string, int>>`, `tuple[int, string]`. */
function parseType(text: string): TypeShape | undefined {
    if (shapeCache.has(text)) return shapeCache.get(text);
    const trimmed = text.trim().replace(/\?+$/, "");
    const shape = parseShape(trimmed);
    shapeCache.set(text, shape);
    return shape;
}

/** Type spellings repeat heavily; parsing them once keeps call checks cheap. */
const shapeCache = new Map<string, TypeShape | undefined>();

function parseShape(text: string): TypeShape | undefined {
    if (text.endsWith("[]")) {
        const element = parseShape(text.slice(0, -2));
        return element ? { base: "List", args: [element] } : undefined;
    }
    if (text.startsWith("tuple[") && text.endsWith("]")) {
        const args = splitTypeArgs(text.slice("tuple[".length, -1));
        return args ? { base: "tuple", args } : undefined;
    }
    const open = text.indexOf("<");
    if (open > 0 && text.endsWith(">")) {
        const base = text.slice(0, open).trim();
        if (!isTypeName(base)) return undefined;
        const args = splitTypeArgs(text.slice(open + 1, -1));
        return args ? { base, args } : undefined;
    }
    return isTypeName(text) ? { base: text, args: [] } : undefined;
}

/** Splits `int, List<string>` on top-level commas. */
function splitTypeArgs(text: string): TypeShape[] | undefined {
    const parts: string[] = [];
    let depth = 0;
    let current = "";
    for (const character of text) {
        if (character === "<" || character === "[") depth++;
        else if (character === ">" || character === "]") depth--;
        if (depth < 0) return undefined;
        if (character === "," && depth === 0) {
            parts.push(current);
            current = "";
            continue;
        }
        current += character;
    }
    if (depth !== 0) return undefined;
    parts.push(current);
    const shapes: TypeShape[] = [];
    for (const part of parts) {
        const shape = parseShape(part.trim());
        if (!shape) return undefined;
        shapes.push(shape);
    }
    return shapes;
}

/** A plain name: no `.` (module aliases are left to name resolution). */
function isTypeName(name: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/** Same type, an implicit numeric conversion, or a template/`any` placeholder. */
function compatible(expected: string, actual: string): boolean {
    if (expected === actual) return true;
    // `Foo?` accepts `Foo` (and `null`).
    if (expected.replace(/\?+$/, "") === actual.replace(/\?+$/, "")) return true;
    if (expected === "any" || actual === "any") return true;
    if (expected === "self" || actual === "self") return true;
    // A `char` widens to a `string`.
    if (expected.replace(/\?+$/, "") === "string" && actual === "char") return true;
    if (/^[A-Z]$/.test(expected) || /^[A-Z]$/.test(actual)) return true;
    if (NUMERIC.has(expected) && NUMERIC.has(actual)) return true;
    return false;
}
