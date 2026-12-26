import { Token } from "../lexer/token";

/**
 * Lossless-ish AST for Vox, aimed at language-server features rather than code
 * generation: every *name* keeps the token it came from so hover, go-to
 * definition, references and rename can use exact source ranges.
 *
 * Offsets are UTF-16 code unit offsets into the source text.
 */

export interface NodeBase {
    /** Inclusive start offset. */
    start: number;
    /** Exclusive end offset. */
    end: number;
    parent?: AstNode;
}

export type NodeKind = AstNode["kind"];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TypeRef extends NodeBase {
    kind: "type";
    /** Canonical short name, e.g. `List`, `int`, `Code.math.Vector2`. */
    name: string;
    /** All name segments; the last one is `name`. */
    segments: string[];
    /** Tokens for each segment (for definition/hover on types). */
    segmentTokens: Token[];
    /** Generic arguments, e.g. the `int` in `List<int>`. */
    args: TypeRef[];
    /** `T?` nullable suffix. */
    nullable: boolean;
    /** Token of the closing `>` or of the name when there are no args. */
    nameToken?: Token;
}

// ---------------------------------------------------------------------------
// Declarations
// ---------------------------------------------------------------------------

export type AccessModifier = "public" | "private" | "protected" | "friend";

export interface Attribute extends NodeBase {
    kind: "attribute";
    name: string;
    nameToken: Token;
    args: Expression[];
}

export interface Param extends NodeBase {
    kind: "param";
    type: TypeRef;
    name: string;
    nameToken: Token;
    defaultValue?: Expression;
    isRef: boolean;
    isConst: boolean;
    /** `*string texts` — the parameter collects the remaining arguments. */
    isRest: boolean;
    /** `/` positional-only marker appears after this param. */
    positionalOnly: boolean;
    /** `*` named-only marker appears before this param. */
    namedOnly: boolean;
}

export interface UsingDecl extends NodeBase {
    kind: "using";
    /** Import path segments, e.g. ["Code", "math"]. */
    path: string[];
    pathTokens: Token[];
    /** `using X.*;` — also implicitly true for `using Code;`. */
    importAll: boolean;
    /** Optional alias (`using Code.math as m;`), if supported by the grammar. */
    alias?: string;
    aliasToken?: Token;
    /** 2.3.0: `from <module> using a, b;` — names imported without a prefix. */
    from?: boolean;
    /** Names selected by a `from` import (empty when `from ... using *`). */
    names?: string[];
    nameTokens?: Token[];
    /** The module path as written, e.g. `.sub`, `..GameNode`, `Code/window`. */
    rawPath?: string;
}

export interface VariableDeclarator extends NodeBase {
    kind: "declarator";
    name: string;
    nameToken: Token;
    initializer?: Expression;
    constraint?: Constraint;
    /** 2.4.0 read/write accessors: `int count : read { ... }, write { ... } = 0;` */
    accessors?: VariableAccessor[];
}

/** One `read` / `write` accessor of a variable declaration. */
export interface VariableAccessor extends NodeBase {
    kind: "accessor";
    accessor: "read" | "write";
    accessorToken: Token;
    /** Custom body; absent for `: read, write`. */
    body?: Block;
}

export interface Constraint extends NodeBase {
    kind: "constraint";
    className: string;
    classNameTokens: Token[];
    args: Expression[];
    /** Additional constraints chained with `&`. */
    extra: Constraint[];
}

export interface VariableDecl extends NodeBase {
    kind: "variable";
    type: TypeRef | undefined;
    /** `const` before the type. */
    isConst: boolean;
    declarators: VariableDeclarator[];
    doc?: string;
    /** `@reactive int x;` */
    attributes: Attribute[];
    /** `self.x = ...` style field without explicit type (rare). */
    isGlobal: boolean;
    /** 2.2.0: top-level `private`/`public` declarations. */
    access?: AccessModifier;
}

export interface FieldDecl extends Omit<VariableDecl, "kind"> {
    kind: "field";
    access: AccessModifier | undefined;
    isStatic: boolean;
    /** `weak` — a field that does not keep the object alive. */
    isWeak: boolean;
    isOverride: boolean;
    isAbstract: boolean;
    isFriend: boolean;
}

export interface FunctionDecl extends NodeBase {
    kind: "function";
    returnType: TypeRef | undefined;
    name: string;
    nameToken: Token;
    params: Param[];
    body?: Block;
    doc?: string;
    attributes: Attribute[];
    access?: AccessModifier;
    isStatic: boolean;
    isOverride: boolean;
    isAbstract: boolean;
    isConst: boolean;
    isAsync: boolean;
    /** Signal subscription (`fn(...): sigName {}`). */
    subscribesTo?: Token[];
    typeParams: string[];
    /** True for a `T name(...);` forward declaration. */
    isPrototype: boolean;
}

export interface ConstructorDecl extends Omit<FunctionDecl, "kind"> {
    kind: "constructor";
}

export interface SignalDecl extends NodeBase {
    kind: "signal";
    name: string;
    nameToken: Token;
    params: Param[];
}

export interface EnumMember extends NodeBase {
    kind: "enumMember";
    name: string;
    nameToken: Token;
    initializer?: Expression;
}

export interface EnumDecl extends NodeBase {
    kind: "enum";
    name: string;
    nameToken: Token;
    /** Optional underlying type. */
    baseType?: TypeRef;
    members: EnumMember[];
    doc?: string;
    attributes: Attribute[];
    access?: AccessModifier;
}

export interface ClassDecl extends NodeBase {
    kind: "class";
    classKind: "class" | "struct" | "interface";
    name: string;
    nameToken: Token;
    bases: TypeRef[];
    members: ClassMember[];
    doc?: string;
    attributes: Attribute[];
    access?: AccessModifier;
    isAbstract: boolean;
    isAppend: boolean;
    isCanAppend: boolean;
    typeParams: string[];
    /** 2.4.0 `friend hp : read;` / `friend * : write;` permissions. */
    friends?: FriendPermission[];
}

/** A `friend <name> : read, write;` declaration inside a `CanAppend` class. */
export interface FriendPermission {
    name: string;
    nameToken?: Token;
    read: boolean;
    write: boolean;
    start: number;
    end: number;
}

export interface NamespaceDecl extends NodeBase {
    kind: "namespace";
    name: string;
    nameToken: Token;
    body: Statement[];
    /** 2.2.0: `private namespace detail { }`. */
    access?: AccessModifier;
}

export interface ExternBlock extends NodeBase {
    kind: "extern";
    body: Declaration[];
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

export interface Block extends NodeBase {
    kind: "block";
    statements: Statement[];
}

export interface ExpressionStatement extends NodeBase {
    kind: "expressionStatement";
    expression: Expression;
}

export interface IfStatement extends NodeBase {
    kind: "if";
    condition: Expression;
    then: Statement;
    else?: Statement;
}

export interface WhileStatement extends NodeBase {
    kind: "while";
    condition: Expression;
    body: Statement;
}

export interface DoWhileStatement extends NodeBase {
    kind: "doWhile";
    body: Statement;
    condition: Expression;
}

export interface ForStatement extends NodeBase {
    kind: "for";
    initializer?: Statement;
    condition?: Expression;
    update?: Expression;
    body: Statement;
}

export interface ForeachVariable extends NodeBase {
    kind: "foreachVariable";
    type?: TypeRef;
    name: string;
    nameToken: Token;
}

export interface ForeachStatement extends NodeBase {
    kind: "foreach";
    variables: ForeachVariable[];
    iterables: Expression[];
    body: Statement;
}

export interface SwitchCase extends NodeBase {
    kind: "case";
    isDefault: boolean;
    value?: Expression;
    /** `when` guard; a bare type name is represented as a TypeRef in `typeGuard`. */
    guard?: Expression;
    typeGuard?: TypeRef;
    body: Block;
}

export interface SwitchStatement extends NodeBase {
    kind: "switch";
    expression: Expression;
    cases: SwitchCase[];
}

export interface CatchClause extends NodeBase {
    kind: "catch";
    type?: TypeRef;
    name?: string;
    nameToken?: Token;
    body: Block;
}

export interface TryStatement extends NodeBase {
    kind: "try";
    body: Block;
    catches: CatchClause[];
    finallyBody?: Block;
}

export interface WithStatement extends NodeBase {
    kind: "with";
    expression: Expression;
    body: Block;
}

export interface RaiseStatement extends NodeBase {
    kind: "raise";
    expression: Expression;
}

export interface ReturnStatement extends NodeBase {
    kind: "return";
    expression?: Expression;
}

export interface BreakStatement extends NodeBase {
    kind: "break";
}

export interface ContinueStatement extends NodeBase {
    kind: "continue";
}

export interface NestedFunctionStatement extends NodeBase {
    kind: "nestedFunction";
    declaration: FunctionDecl;
}

export type Statement =
    | Block
    | ExpressionStatement
    | IfStatement
    | WhileStatement
    | DoWhileStatement
    | ForStatement
    | ForeachStatement
    | SwitchStatement
    | TryStatement
    | WithStatement
    | RaiseStatement
    | ReturnStatement
    | BreakStatement
    | ContinueStatement
    | NestedFunctionStatement
    | VariableDecl
    | FieldDecl
    | FunctionDecl
    | ConstructorDecl
    | ClassDecl
    | EnumDecl
    | NamespaceDecl
    | ExternBlock
    | SignalDecl;

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

export interface Identifier extends NodeBase {
    kind: "identifier";
    name: string;
    nameToken: Token;
}

export interface SelfExpression extends NodeBase {
    kind: "self";
    token: Token;
}

export interface SuperExpression extends NodeBase {
    kind: "super";
    token: Token;
}

export interface OtherExpression extends NodeBase {
    kind: "other";
    token: Token;
}

export interface Literal extends NodeBase {
    kind: "literal";
    literalKind: "number" | "float" | "string" | "char" | "bool" | "null" | "interp";
    value: string;
    token: Token;
}

export interface ListLiteral extends NodeBase {
    kind: "list";
    elements: Expression[];
}

/** `[result; int x in range(10) when x > 2, int y = f(x)]` (2.0.0 / 2.4.0). */
export interface ListComprehension extends NodeBase {
    kind: "comprehension";
    result: Expression;
    clauses: ComprehensionClause[];
    /** `when` filter. */
    condition?: Expression;
    /** `while` break condition. */
    whileCondition?: Expression;
}

/** One `Type name in iterable` or (2.4.0) `Type name = value` clause. */
export interface ComprehensionClause extends NodeBase {
    kind: "comprehensionClause";
    type?: TypeRef;
    name: string;
    nameToken: Token;
    iterable?: Expression;
    value?: Expression;
    isAssignment: boolean;
}

export interface DictEntry extends NodeBase {
    kind: "dictEntry";
    key: Expression;
    value: Expression;
}

export interface DictLiteral extends NodeBase {
    kind: "dict";
    entries: DictEntry[];
}

export interface MemberAccess extends NodeBase {
    kind: "memberAccess";
    object: Expression;
    member: string;
    memberToken: Token;
}

export interface IndexAccess extends NodeBase {
    kind: "index";
    object: Expression;
    index: Expression;
}

export interface SliceAccess extends NodeBase {
    kind: "slice";
    object: Expression;
    startExpr?: Expression;
    endExpr?: Expression;
}

export interface Argument extends NodeBase {
    kind: "argument";
    /** Named argument (`sep="\t"`); undefined for positional. */
    name?: string;
    nameToken?: Token;
    value: Expression;
    isRef: boolean;
}

export interface CallExpression extends NodeBase {
    kind: "call";
    callee: Expression;
    args: Argument[];
    typeArgs: TypeRef[];
}

export interface NewExpression extends NodeBase {
    kind: "new";
    type: TypeRef;
    args: Argument[];
}

export interface CastExpression extends NodeBase {
    kind: "cast";
    type: TypeRef;
    expression: Expression;
}

export interface UnaryExpression extends NodeBase {
    kind: "unary";
    operator: string;
    operand: Expression;
}

export interface PostfixExpression extends NodeBase {
    kind: "postfix";
    operator: "++" | "--";
    operand: Expression;
}

export interface BinaryExpression extends NodeBase {
    kind: "binary";
    operator: string;
    left: Expression;
    right: Expression;
}

export interface AssignmentExpression extends NodeBase {
    kind: "assignment";
    operator: string;
    target: Expression;
    value: Expression;
}

export interface TernaryExpression extends NodeBase {
    kind: "ternary";
    condition: Expression;
    whenTrue: Expression;
    whenFalse: Expression;
}

export interface NullCoalesceExpression extends NodeBase {
    kind: "nullCoalesce";
    left: Expression;
    right: Expression;
}

export interface IsExpression extends NodeBase {
    kind: "is";
    expression: Expression;
    type?: TypeRef;
    isNull: boolean;
}

export interface TypeofExpression extends NodeBase {
    kind: "typeof";
    expression: Expression;
}

export interface LambdaExpression extends NodeBase {
    kind: "lambda";
    params: Param[];
    body: Block | Expression;
    byRef: boolean;
}

export interface AssignExprExpression extends NodeBase {
    kind: "assignExpr";
    assignments: AssignmentExpression[];
    result: Expression;
}

export interface ErrorExpression extends NodeBase {
    kind: "errorExpression";
}

export type Expression =
    | Identifier
    | SelfExpression
    | SuperExpression
    | OtherExpression
    | Literal
    | ListLiteral
    | ListComprehension
    | DictLiteral
    | MemberAccess
    | IndexAccess
    | SliceAccess
    | CallExpression
    | NewExpression
    | CastExpression
    | UnaryExpression
    | PostfixExpression
    | BinaryExpression
    | AssignmentExpression
    | TernaryExpression
    | NullCoalesceExpression
    | IsExpression
    | TypeofExpression
    | LambdaExpression
    | AssignExprExpression
    | ErrorExpression;

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

export type Declaration =
    | ClassDecl
    | EnumDecl
    | FunctionDecl
    | VariableDecl
    | FieldDecl
    | NamespaceDecl
    | ExternBlock
    | SignalDecl
    | ConstructorDecl;

export type ClassMember =
    | FieldDecl
    | FunctionDecl
    | ConstructorDecl
    | ClassDecl
    | EnumDecl
    | SignalDecl
    | VariableDecl;

export interface Program extends NodeBase {
    kind: "program";
    using: UsingDecl[];
    body: Statement[];
    declarations: Declaration[];
}

export type AstNode =
    | Program
    | Declaration
    | Statement
    | Expression
    | TypeRef
    | Param
    | Attribute
    | UsingDecl
    | VariableDeclarator
    | VariableAccessor
    | ComprehensionClause
    | Constraint
    | EnumMember
    | SwitchCase
    | CatchClause
    | ForeachVariable
    | Argument
    | DictEntry;

export function isIdentifier(node: AstNode | undefined): node is Identifier {
    return node?.kind === "identifier";
}

/** Visits every child node; `parent` links are expected to be set already. */
export function forEachChild(node: AstNode, visit: (child: AstNode) => void): void {
    switch (node.kind) {
        case "program":
            node.using.forEach(visit);
            node.body.forEach(visit);
            return;
        case "using":
            return;
        case "type":
            node.args.forEach(visit);
            return;
        case "attribute":
            node.args.forEach(visit);
            return;
        case "param":
            visit(node.type);
            if (node.defaultValue) visit(node.defaultValue);
            return;
        case "declarator":
            if (node.initializer) visit(node.initializer);
            if (node.constraint) visit(node.constraint);
            node.accessors?.forEach(visit);
            return;
        case "accessor":
            if (node.body) visit(node.body);
            return;
        case "constraint":
            node.args.forEach(visit);
            node.extra.forEach(visit);
            return;
        case "variable":
        case "field":
            if (node.type) visit(node.type);
            node.attributes.forEach(visit);
            node.declarators.forEach(visit);
            return;
        case "function":
        case "constructor":
            if (node.returnType) visit(node.returnType);
            node.attributes.forEach(visit);
            node.params.forEach(visit);
            if (node.body) visit(node.body);
            return;
        case "signal":
            node.params.forEach(visit);
            return;
        case "enumMember":
            if (node.initializer) visit(node.initializer);
            return;
        case "enum":
            if (node.baseType) visit(node.baseType);
            node.attributes.forEach(visit);
            node.members.forEach(visit);
            return;
        case "class":
            node.attributes.forEach(visit);
            node.bases.forEach(visit);
            node.members.forEach(visit);
            return;
        case "namespace":
            node.body.forEach(visit);
            return;
        case "extern":
            node.body.forEach(visit);
            return;
        case "block":
            node.statements.forEach(visit);
            return;
        case "expressionStatement":
            visit(node.expression);
            return;
        case "if":
            visit(node.condition);
            visit(node.then);
            if (node.else) visit(node.else);
            return;
        case "while":
            visit(node.condition);
            visit(node.body);
            return;
        case "doWhile":
            visit(node.body);
            visit(node.condition);
            return;
        case "for":
            if (node.initializer) visit(node.initializer);
            if (node.condition) visit(node.condition);
            if (node.update) visit(node.update);
            visit(node.body);
            return;
        case "foreach":
            node.variables.forEach(visit);
            node.iterables.forEach(visit);
            visit(node.body);
            return;
        case "foreachVariable":
            if (node.type) visit(node.type);
            return;
        case "case":
            if (node.value) visit(node.value);
            if (node.guard) visit(node.guard);
            if (node.typeGuard) visit(node.typeGuard);
            visit(node.body);
            return;
        case "switch":
            visit(node.expression);
            node.cases.forEach(visit);
            return;
        case "catch":
            if (node.type) visit(node.type);
            visit(node.body);
            return;
        case "try":
            visit(node.body);
            node.catches.forEach(visit);
            if (node.finallyBody) visit(node.finallyBody);
            return;
        case "with":
            visit(node.expression);
            visit(node.body);
            return;
        case "raise":
            visit(node.expression);
            return;
        case "return":
            if (node.expression) visit(node.expression);
            return;
        case "break":
        case "continue":
        case "self":
        case "super":
        case "other":
        case "literal":
        case "identifier":
        case "errorExpression":
            return;
        case "list":
            node.elements.forEach(visit);
            return;
        case "comprehension":
            visit(node.result);
            node.clauses.forEach(visit);
            if (node.condition) visit(node.condition);
            if (node.whileCondition) visit(node.whileCondition);
            return;
        case "comprehensionClause":
            if (node.type) visit(node.type);
            if (node.iterable) visit(node.iterable);
            if (node.value) visit(node.value);
            return;
        case "dict":
            node.entries.forEach(visit);
            return;
        case "dictEntry":
            visit(node.key);
            visit(node.value);
            return;
        case "memberAccess":
            visit(node.object);
            return;
        case "index":
            visit(node.object);
            visit(node.index);
            return;
        case "slice":
            visit(node.object);
            if (node.startExpr) visit(node.startExpr);
            if (node.endExpr) visit(node.endExpr);
            return;
        case "argument":
            visit(node.value);
            return;
        case "call":
            visit(node.callee);
            node.typeArgs.forEach(visit);
            node.args.forEach(visit);
            return;
        case "new":
            visit(node.type);
            node.args.forEach(visit);
            return;
        case "cast":
            visit(node.type);
            visit(node.expression);
            return;
        case "unary":
            visit(node.operand);
            return;
        case "postfix":
            visit(node.operand);
            return;
        case "binary":
            visit(node.left);
            visit(node.right);
            return;
        case "assignment":
            visit(node.target);
            visit(node.value);
            return;
        case "ternary":
            visit(node.condition);
            visit(node.whenTrue);
            visit(node.whenFalse);
            return;
        case "nullCoalesce":
            visit(node.left);
            visit(node.right);
            return;
        case "is":
            visit(node.expression);
            if (node.type) visit(node.type);
            return;
        case "typeof":
            visit(node.expression);
            return;
        case "lambda":
            node.params.forEach(visit);
            visit(node.body as AstNode);
            return;
        case "assignExpr":
            node.assignments.forEach(visit);
            visit(node.result);
            return;
        case "nestedFunction":
            visit(node.declaration);
            return;
        default:
            return;
    }
}

/**
 * Depth-first walk over the whole tree (pre-order).
 *
 * Iterative on purpose: the parser builds long left-nested chains
 * (`a + a + a …`, `a.b.b …`) without recursion, so a recursive walk would
 * overflow the stack on input the parser itself accepted.
 */
export function walkAst(root: AstNode, visit: (node: AstNode) => void): void {
    const stack: AstNode[] = [root];
    const children: AstNode[] = [];
    while (stack.length > 0) {
        const node = stack.pop() as AstNode;
        visit(node);
        children.length = 0;
        forEachChild(node, (child) => children.push(child));
        for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
    }
}

interface ChildIndex {
    kids: AstNode[];
    /** Children are in source order and do not overlap, so a binary search is valid. */
    ordered: boolean;
}

const childIndexes = new WeakMap<AstNode, ChildIndex>();

/** Children of a node, in `forEachChild` order, indexed once per tree. */
function childrenOf(node: AstNode): ChildIndex {
    const cached = childIndexes.get(node);
    if (cached) return cached;
    const kids: AstNode[] = [];
    forEachChild(node, (child) => kids.push(child));
    let ordered = true;
    let previousEnd = -1;
    for (const kid of kids) {
        if (kid.start < previousEnd) {
            ordered = false;
            break;
        }
        previousEnd = Math.max(previousEnd, kid.end);
    }
    const index: ChildIndex = { kids, ordered };
    childIndexes.set(node, index);
    return index;
}

/**
 * Finds the innermost node of `root` that contains `offset`.
 *
 * Descends one level at a time. Ordered children are binary searched: a
 * feature such as `references` resolves thousands of offsets, and a linear scan
 * of a 3000-statement block per offset would take tens of seconds.
 */
export function nodeAtOffset(root: AstNode, offset: number): AstNode | undefined {
    if (offset < root.start || offset > root.end) return undefined;
    let best: AstNode = root;
    let node: AstNode | undefined = root;
    while (node) {
        const { kids, ordered } = childrenOf(node);
        let next: AstNode | undefined;
        if (ordered && kids.length > 0) {
            let low = 0;
            let high = kids.length - 1;
            let found = -1;
            while (low <= high) {
                const middle = (low + high) >> 1;
                if (kids[middle].start <= offset) {
                    found = middle;
                    low = middle + 1;
                } else {
                    high = middle - 1;
                }
            }
            if (found >= 0 && offset <= kids[found].end) next = kids[found];
        } else {
            for (const kid of kids) {
                if (offset < kid.start || offset > kid.end) continue;
                if (!next || kid.end - kid.start <= next.end - next.start) next = kid;
            }
        }
        if (!next) break;
        if (next.end - next.start <= best.end - best.start) best = next;
        node = next;
    }
    return best;
}
