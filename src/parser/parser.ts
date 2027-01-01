import { CommentToken, Token, TokenKind } from "../lexer/token";
import {
    Argument,
    AssignExprExpression,
    AssignmentExpression,
    Attribute,
    AstNode,
    BinaryExpression,
    Block,
    BreakStatement,
    CallExpression,
    CatchClause,
    ClassDecl,
    ClassMember,
    Constraint,
    ContinueStatement,
    Declaration,
    DictEntry,
    DictLiteral,
    DoWhileStatement,
    EnumDecl,
    EnumMember,
    Expression,
    ExpressionStatement,
    ExternBlock,
    FieldDecl,
    ForStatement,
    ForeachStatement,
    ForeachVariable,
    FunctionDecl,
    IfStatement,
    IndexAccess,
    LambdaExpression,
    ListLiteral,
    Literal,
    ListComprehension,
    ComprehensionClause,
    MemberAccess,
    NamespaceDecl,
    NestedFunctionStatement,
    NewExpression,
    Param,
    PostfixExpression,
    Program,
    RaiseStatement,
    ReturnStatement,
    SignalDecl,
    SliceAccess,
    Statement,
    SwitchCase,
    SwitchStatement,
    TernaryExpression,
    TryStatement,
    TypeRef,
    UnaryExpression,
    UsingDecl,
    VariableAccessor,
    VariableDecl,
    VariableDeclarator,
    WhileStatement,
    WithStatement,
    FriendPermission,
} from "./ast";
import { forEachChild } from "./ast";

export interface ParseError {
    message: string;
    start: number;
    end: number;
}

export interface ParseResult {
    program: Program;
    errors: ParseError[];
}

/**
 * Maximum recursive-descent nesting. Real code stays far below this; the limit
 * exists so that generated or malformed input cannot overflow the JS stack.
 */
const MAX_NESTING = 300;

const ASSIGNMENT_OPS = new Set<TokenKind>([
    TokenKind.Equal,
    TokenKind.PlusEqual,
    TokenKind.SubEqual,
    TokenKind.MulEqual,
    TokenKind.DivEqual,
    TokenKind.ModEqual,
]);

const BUILTIN_TYPES = new Set<TokenKind>([
    TokenKind.KwInt,
    TokenKind.KwInt8,
    TokenKind.KwInt16,
    TokenKind.KwInt32,
    TokenKind.KwInt64,
    TokenKind.KwUInt8,
    TokenKind.KwUInt16,
    TokenKind.KwUInt32,
    TokenKind.KwUInt64,
    TokenKind.KwByte,
    TokenKind.KwFloat,
    TokenKind.KwDouble,
    TokenKind.KwString,
    TokenKind.KwBool,
    TokenKind.KwChar,
    TokenKind.KwVoid,
    TokenKind.KwAny,
]);

const CONTAINER_TYPES = new Set<TokenKind>([
    TokenKind.KwList,
    TokenKind.KwFinalList,
    TokenKind.KwDict,
    TokenKind.KwFinalDict,
    TokenKind.KwTuple,
]);

/** Keywords that can never start a statement expression. */
const STATEMENT_KEYWORDS = new Set<TokenKind>([
    TokenKind.KwIf,
    TokenKind.KwElse,
    TokenKind.KwFor,
    TokenKind.KwForeach,
    TokenKind.KwWhile,
    TokenKind.KwDo,
    TokenKind.KwSwitch,
    TokenKind.KwCase,
    TokenKind.KwDefault,
    TokenKind.KwTry,
    TokenKind.KwCatch,
    TokenKind.KwFinally,
    TokenKind.KwWith,
    TokenKind.KwReturn,
    TokenKind.KwRaise,
    TokenKind.KwBreak,
    TokenKind.KwContinue,
    TokenKind.KwClass,
    TokenKind.KwStruct,
    TokenKind.KwInterface,
    TokenKind.KwEnum,
    TokenKind.KwNamespace,
    TokenKind.KwExtern,
    TokenKind.KwSignal,
    TokenKind.Using,
    TokenKind.KwPublic,
    TokenKind.KwPrivate,
    TokenKind.KwProtected,
    TokenKind.KwStatic,
    TokenKind.KwAbstract,
    TokenKind.KwOverride,
    TokenKind.KwFriend,
    TokenKind.KwConst,
    TokenKind.KwTypeof,
    TokenKind.KwNew,
]);

export function parse(text: string, tokens: Token[], comments: CommentToken[]): ParseResult {
    const parser = new Parser(text, tokens, comments);
    const result = parser.parseProgram();
    linkParents(result.program);
    return result;
}

/** Sets `parent` links so consumers can walk upwards from a node. */
export function linkParents(root: AstNode): void {
    const stack: AstNode[] = [root];
    while (stack.length > 0) {
        const node = stack.pop() as AstNode;
        forEachChild(node, (child) => {
            child.parent = node;
            stack.push(child);
        });
    }
}

class Parser {
    private pos = 0;
    private errors: ParseError[] = [];
    private readonly docs: CommentToken[];
    private readonly knownTypes = new Set<string>();
    private readonly silentStack: boolean[] = [];
    private readonly reportedErrors = new Set<string>();
    private readonly pendingFriends: FriendPermission[] = [];
    private steps = 0;
    private readonly stepBudget: number;
    private runawayToken: Token | undefined;
    private depth = 0;
    private depthExceeded = false;

    constructor(
        private readonly text: string,
        private readonly tokens: Token[],
        comments: CommentToken[],
    ) {
        this.docs = comments.filter((c) => c.doc);
        this.stepBudget = tokens.length * 50 + 10_000;
        this.prescanDeclarations();
    }

    // ------------------------------------------------------------------
    // Token helpers
    // ------------------------------------------------------------------

    private get current(): Token {
        return this.tokens[Math.min(this.pos, this.tokens.length - 1)];
    }

    private peek(offset: number): Token {
        return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
    }

    private at(kind: TokenKind): boolean {
        return this.current.kind === kind;
    }

    private atAny(...kinds: TokenKind[]): boolean {
        return kinds.includes(this.current.kind);
    }

    private get silent(): boolean {
        return this.silentStack.length > 0 && this.silentStack[this.silentStack.length - 1];
    }

    private advance(): Token {
        const token = this.current;
        if (token.kind !== TokenKind.EndOfFile) {
            this.pos++;
            // Safety net: a language server must never spin forever on
            // malformed input. A well-formed parse advances ~1-2x per token.
            this.steps++;
            if (this.steps > this.stepBudget) {
                this.runawayToken = token;
                this.pos = this.tokens.length - 1;
                return this.current;
            }
        }
        return token;
    }

    /**
     * Reserves one level of recursion. Recursive descent needs a hard ceiling:
     * a file full of nested `(`/`{` would otherwise overflow the JavaScript
     * stack, and an overflow escapes `parse()` as an exception.
     */
    private enterNesting(): boolean {
        if (++this.depth <= MAX_NESTING) return true;
        this.depth--;
        if (!this.depthExceeded) {
            this.depthExceeded = true;
            this.error(`Code is nested more than ${MAX_NESTING} levels deep`);
        }
        return false;
    }

    private match(kind: TokenKind): boolean {
        if (this.at(kind)) {
            this.advance();
            return true;
        }
        return false;
    }

    private expect(kind: TokenKind, message?: string): boolean {
        if (this.match(kind)) return true;
        this.error(message ?? `Expected '${tokenText(kind)}' but found ${describe(this.current)}`);
        return false;
    }

    private error(message: string, token: Token = this.current): void {
        if (this.silent) return;
        const start = token.start;
        const end = Math.max(token.end, start + 1);
        // Avoid duplicate diagnostics on the same span. A `Set` keeps this O(1):
        // a file where most tokens fail would otherwise be quadratic.
        const key = `${start}\u0000${message}`;
        if (this.reportedErrors.has(key)) return;
        this.reportedErrors.add(key);
        this.errors.push({ message, start, end });
    }

    private prevEnd(): number {
        const index = this.pos - 1;
        return index >= 0 ? this.tokens[index].end : 0;
    }

    private mk<T extends AstNode>(startPos: number, node: Record<string, unknown>): T {
        const start = this.tokens[Math.min(startPos, this.tokens.length - 1)].start;
        return this.mkAt<T>(start, node);
    }

    /** Like `mk`, but `startOffset` is a character offset instead of a token index. */
    private mkAt<T extends AstNode>(startOffset: number, node: Record<string, unknown>): T {
        const start = Math.max(0, startOffset);
        const end = Math.max(start, this.prevEnd());
        return { ...node, start, end } as unknown as T;
    }

    /**
     * Trial-parses `(paramTypes...)` to decide whether a `(` after a type is a
     * function-type parameter list or an argument list. A cast operand or a
     * `new` argument list starts with an expression (`self.x`, a call, ...) and
     * fails the trial, so the parser backs off cleanly.
     */
    private functionTypeAhead(open: number): boolean {
        const savePos = this.pos;
        this.pos = open;
        this.silentStack.push(true);
        let ok = true;
        this.advance(); // '('
        while (ok && !this.at(TokenKind.RParen)) {
            if (this.at(TokenKind.EndOfFile)) {
                ok = false;
                break;
            }
            while (this.atAny(TokenKind.KwRef, TokenKind.KwConst, TokenKind.Amp)) this.advance();
            const type = this.parseType();
            if (!type) {
                ok = false;
                break;
            }
            if (this.at(TokenKind.Identifier)) this.advance();
            if (!this.match(TokenKind.Comma)) break;
        }
        if (ok && !this.at(TokenKind.RParen)) ok = false;
        this.silentStack.pop();
        this.pos = savePos;
        return ok;
    }

    private isTypeStart(token: Token = this.current): boolean {
        if (BUILTIN_TYPES.has(token.kind) || CONTAINER_TYPES.has(token.kind)) return true;
        if (token.kind === TokenKind.KwSelf) return true;
        if (token.kind === TokenKind.Identifier) return true;
        return false;
    }

    /** Pre-scan declarations so `(Foo)x` casts and lambdas can be recognized. */
    private prescanDeclarations(): void {
        for (let i = 0; i < this.tokens.length; i++) {
            const token = this.tokens[i];
            if (
                token.kind === TokenKind.KwClass ||
                token.kind === TokenKind.KwStruct ||
                token.kind === TokenKind.KwInterface ||
                token.kind === TokenKind.KwEnum
            ) {
                const name = this.tokens[i + 1];
                if (name && name.kind === TokenKind.Identifier) this.knownTypes.add(name.value);
            }
        }
    }

    private docFor(start: number): string | undefined {
        // Find the last doc comment ending before `start` with only whitespace between.
        let lo = 0;
        let hi = this.docs.length - 1;
        let candidate: CommentToken | undefined;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (this.docs[mid].end <= start) {
                candidate = this.docs[mid];
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (!candidate) return undefined;
        const between = this.text.slice(candidate.end, start);
        if (between.trim().length > 0) return undefined;
        return candidate.body.trim();
    }

    // ------------------------------------------------------------------
    // Program
    // ------------------------------------------------------------------

    parseProgram(): ParseResult {
        const startPos = this.pos;
        const using: UsingDecl[] = [];
        const body: Statement[] = [];
        const declarations: Declaration[] = [];

        while (!this.at(TokenKind.EndOfFile)) {
            const before = this.pos;
            const item = this.parseTopLevelItem();
            if (item) {
                if (item.kind === "using") using.push(item);
                else {
                    body.push(item as Statement);
                    if (isDeclaration(item)) declarations.push(item as Declaration);
                }
            }
            if (this.pos === before) {
                // No progress: skip the offending token so we never loop.
                this.error(`Unexpected token ${describe(this.current)}`);
                this.advance();
            }
        }

        const program: Program = this.mk<Program>(startPos, {
            kind: "program",
            using,
            body,
            declarations,
        });
        if (this.runawayToken) {
            this.errors.push({
                message: `Parser stopped after consuming too many tokens near ${describe(this.runawayToken)}`,
                start: this.runawayToken.start,
                end: Math.max(this.runawayToken.end, this.runawayToken.start + 1),
            });
        }
        return { program, errors: this.errors };
    }

    private parseTopLevelItem(): Statement | UsingDecl | undefined {
        if (this.at(TokenKind.Using)) return this.parseUsing();
        if (this.at(TokenKind.KwFrom)) return this.parseFromUsing();
        if (this.at(TokenKind.At)) {
            const attributes = this.parseAttributes();
            return this.parseAfterAttributes(attributes);
        }
        return this.parseAfterAttributes([]);
    }

    private parseAfterAttributes(attributes: Attribute[]): Statement | undefined {
        let isModify = false;
        if (this.at(TokenKind.KwModify)) {
            isModify = true;
            this.advance();
        }
        // 2.2.0: a top-level declaration may be `private` (module-private).
        let access: "public" | "private" | "protected" | undefined;
        while (this.atAny(TokenKind.KwPublic, TokenKind.KwPrivate, TokenKind.KwProtected)) {
            access = this.advance().value as "public" | "private" | "protected";
        }
        // 2.2.0: `async T f()` — an async function returns Task<T>.
        let isAsync = false;
        if (this.at(TokenKind.KwAsync)) {
            isAsync = true;
            this.advance();
        }
        const templateParams = this.parseTemplatePrefix();

        // `abstract class Foo { ... }` — the modifiers on members are handled
        // inside the class body, so only the class-level prefix is consumed here.
        let isAbstractClass = false;
        const afterAbstract = this.tokens[this.pos + 1];
        if (
            this.at(TokenKind.KwAbstract) &&
            afterAbstract &&
            (afterAbstract.kind === TokenKind.KwClass ||
                afterAbstract.kind === TokenKind.KwStruct ||
                afterAbstract.kind === TokenKind.KwInterface)
        ) {
            this.advance();
            isAbstractClass = true;
        }

        if (this.at(TokenKind.KwCanAppend) || this.at(TokenKind.KwAppend)) {
            const isAppend = this.at(TokenKind.KwAppend);
            this.advance();
            if (!this.at(TokenKind.KwClass)) {
                this.error("Expected 'class' after 'CanAppend'/'Append'");
            } else {
                const cls = this.parseClass(attributes, {
                    isInterface: false,
                    isAppend,
                    isCanAppend: !isAppend,
                    isAbstract: isAbstractClass,
                    templateParams,
                    access,
                });
                return cls;
            }
        }
        if (this.at(TokenKind.KwClass) || this.at(TokenKind.KwStruct)) {
            return this.parseClass(attributes, {
                isInterface: false,
                isAppend: false,
                isCanAppend: false,
                isAbstract: isAbstractClass,
                templateParams,
                access,
            });
        }
        if (this.at(TokenKind.KwInterface)) {
            return this.parseClass(attributes, {
                isInterface: true,
                isAppend: false,
                isCanAppend: false,
                isAbstract: false,
                templateParams,
                access,
            });
        }
        if (this.at(TokenKind.KwEnum)) return this.parseEnum(attributes);
        if (this.at(TokenKind.KwNamespace)) return this.parseNamespace(access);
        if (this.at(TokenKind.KwExtern)) return this.parseExtern();
        if (this.at(TokenKind.KwSignal)) return this.parseSignal();

        if (this.startsDeclaration()) {
            return this.parseDeclaration(true, attributes, isModify, templateParams, access, isAsync);
        }
        return this.parseStatement();
    }

    private parseUsing(): UsingDecl {
        const startPos = this.pos;
        this.advance(); // using
        const pathTokens: Token[] = [];
        const path: string[] = [];
        let importAll = false;
        while (!this.at(TokenKind.Semicolon) && !this.at(TokenKind.EndOfFile)) {
            const token = this.advance();
            if (token.kind === TokenKind.Dot || token.kind === TokenKind.Div) continue;
            if (token.kind === TokenKind.Mul) {
                importAll = true;
                continue;
            }
            if (
                token.kind === TokenKind.Identifier ||
                token.kind === TokenKind.KwList ||
                token.kind === TokenKind.KwDict ||
                token.kind === TokenKind.KwFinalList ||
                token.kind === TokenKind.KwFinalDict
            ) {
                pathTokens.push(token);
                path.push(token.value);
            } else {
                this.error(`Unexpected token '${token.text}' in 'using' declaration`);
            }
        }
        this.expect(TokenKind.Semicolon, "Expected ';' after 'using' declaration");
        if (path.join(".") === "Code") importAll = true;
        return this.mk<UsingDecl>(startPos, { kind: "using", path, pathTokens, importAll });
    }

    /**
     * 2.3.0 `from <module path> using <name>[, <name>...];` (2.3.0 import form).
     *
     *     from Code.time using now, sleep;
     *     from Code.random using (Random, shuffle);
     *     from .GameNode using GameNode;
     *     from .. using boot;
     *     from Code.random using *;
     */
    private parseFromUsing(): UsingDecl {
        const startPos = this.pos;
        this.advance(); // from
        const pathTokens: Token[] = [];
        const path: string[] = [];
        let rawPath = "";
        while (
            !this.at(TokenKind.Using) &&
            !this.at(TokenKind.Semicolon) &&
            !this.at(TokenKind.EndOfFile)
        ) {
            const token = this.advance();
            pathTokens.push(token);
            rawPath += token.text;
            if (token.kind === TokenKind.Identifier) path.push(token.value);
        }
        if (!this.at(TokenKind.Using)) {
            this.error("Expected 'using' after 'from'");
        } else {
            this.advance();
        }
        // Optional parentheses around the name list.
        const parenthesized = this.match(TokenKind.LParen);
        const names: string[] = [];
        const nameTokens: Token[] = [];
        let importAll = false;
        if (this.at(TokenKind.Mul)) {
            importAll = true;
            this.advance();
        } else {
            while (this.at(TokenKind.Identifier)) {
                const token = this.advance();
                names.push(token.value);
                nameTokens.push(token);
                if (!this.match(TokenKind.Comma)) break;
            }
        }
        if (parenthesized) this.expect(TokenKind.RParen, "Expected ')' after imported names");
        this.expect(TokenKind.Semicolon, "Expected ';' after 'from ... using' declaration");
        if (names.length === 0 && !importAll) {
            this.error("Expected at least one name in 'from ... using ...'");
        }
        const normalized = rawPath.replace(/\.v(oxs)?$/i, "").split("/");
        const segments = normalized[0]?.startsWith(".") ? [] : normalized.flatMap((part) => part.split(".")).filter(Boolean);
        return this.mk<UsingDecl>(startPos, {
            kind: "using",
            path: segments.length > 0 ? segments : path,
            pathTokens,
            importAll,
            from: true,
            names,
            nameTokens,
            rawPath,
        });
    }

    private parseNamespace(access?: "public" | "private" | "protected"): NamespaceDecl {
        const startPos = this.pos;
        this.advance(); // namespace
        const nameToken = this.current;
        let name = "";
        if (this.at(TokenKind.Identifier)) {
            name = this.advance().value;
        } else {
            this.error("Expected namespace name after 'namespace'");
        }
        const body: Statement[] = [];
        if (this.advanceBalancedBlock(body)) {
            // parsed
        }
        return this.mk<NamespaceDecl>(startPos, { kind: "namespace", name, nameToken, body, access });
    }

    private advanceBalancedBlock(body: Statement[]): boolean {
        if (!this.expect(TokenKind.LBrace, "Expected '{' to open block")) return false;
        while (!this.at(TokenKind.RBrace) && !this.at(TokenKind.EndOfFile)) {
            const before = this.pos;
            const beforeErrors = this.errors.length;
            const statement = this.parseAfterAttributes(this.at(TokenKind.At) ? this.parseAttributes() : []);
            if (statement) body.push(statement);
            if (this.pos === before && this.errors.length === beforeErrors) {
                this.advance();
            } else if (this.pos === before) {
                this.advance();
            }
        }
        this.expect(TokenKind.RBrace, "Expected '}' to close block");
        return true;
    }

    private parseExtern(): ExternBlock {
        const startPos = this.pos;
        this.advance(); // extern
        const body: Declaration[] = [];
        if (this.expect(TokenKind.LBrace, "Expected '{' after 'extern'")) {
            while (!this.at(TokenKind.RBrace) && !this.at(TokenKind.EndOfFile)) {
                const before = this.pos;
                const templateParams = this.parseTemplatePrefix();
                const decl = this.parseDeclaration(true, [], false, templateParams);
                if (decl) body.push(decl);
                if (this.pos === before) this.advance();
            }
            this.expect(TokenKind.RBrace, "Expected '}' to close extern block");
        }
        return this.mk<ExternBlock>(startPos, { kind: "extern", body });
    }

    private parseSignal(): SignalDecl {
        const startPos = this.pos;
        this.advance(); // signal
        const nameToken = this.current;
        const name = this.at(TokenKind.Identifier) ? this.advance().value : "";
        if (!name) this.error("Expected signal name after 'signal'");
        const params = this.parseParamList();
        this.expect(TokenKind.Semicolon, "Expected ';' after signal declaration");
        return this.mk<SignalDecl>(startPos, { kind: "signal", name, nameToken, params });
    }

    private parseTemplatePrefix(): string[] {
        if (!this.at(TokenKind.KwTemplate)) return [];
        const params: string[] = [];
        this.advance(); // template
        this.expect(TokenKind.Less, "Expected '<' after 'template'");
        // The compiler requires at least one `typename Name`. Reject empty or
        // otherwise malformed lists instead of silently accepting `template<>`.
        if (
            this.at(TokenKind.Greater) ||
            this.at(TokenKind.Shr) ||
            this.at(TokenKind.EndOfFile)
        ) {
            this.error("Expected 'typename' in template parameter list");
        } else {
            while (true) {
                if (!this.at(TokenKind.KwTypename)) {
                    this.error("Expected 'typename' in template parameter list");
                    break;
                }
                this.advance();
                if (this.at(TokenKind.Identifier)) params.push(this.advance().value);
                else this.error("Expected template parameter name");
                if (!this.match(TokenKind.Comma)) break;
            }
        }
        this.eatGreater();
        return params;
    }

    private eatGreater(): void {
        if (this.at(TokenKind.Greater)) {
            this.advance();
        } else if (this.at(TokenKind.Shr)) {
            // `>>` closes two generic argument lists: `Dict<string, List<int>>`.
            // Replace the token with two `>` tokens so that every character of
            // the source is covered by a token (formatting and semantic tokens
            // reconstruct the text from the token stream).
            const token = this.current;
            const close = (start: number, end: number): Token => ({
                ...token,
                kind: TokenKind.Greater,
                text: ">",
                value: ">",
                start,
                end,
            });
            this.tokens.splice(this.pos, 1, close(token.start, token.start + 1), close(token.start + 1, token.end));
            this.advance();
        } else {
            this.error(`Expected '>' but found ${describe(this.current)}`);
        }
    }

    private parseAttributes(): Attribute[] {
        const attributes: Attribute[] = [];
        while (this.at(TokenKind.At)) {
            const startPos = this.pos;
            this.advance(); // @
            if (!this.at(TokenKind.Identifier)) {
                this.error("Expected attribute name after '@'");
                continue;
            }
            const nameToken = this.advance();
            const args: Expression[] = [];
            if (this.match(TokenKind.LParen)) {
                if (!this.at(TokenKind.RParen)) {
                    do {
                        const arg = this.parseExpression();
                        if (arg) args.push(arg);
                    } while (this.match(TokenKind.Comma));
                }
                this.expect(TokenKind.RParen, "Expected ')' after attribute arguments");
            }
            attributes.push(
                this.mk<Attribute>(startPos, {
                    kind: "attribute",
                    name: nameToken.value,
                    nameToken,
                    args,
                }),
            );
        }
        return attributes;
    }

    // ------------------------------------------------------------------
    // Declarations
    // ------------------------------------------------------------------

    private startsDeclaration(): boolean {
        if (this.at(TokenKind.KwConst)) return true;
        if (CONTAINER_TYPES.has(this.current.kind)) return true;

        if (BUILTIN_TYPES.has(this.current.kind)) {
            if (this.peek(1).kind === TokenKind.Identifier) return true;
            if (this.peek(1).kind === TokenKind.Equal) return true;
            if (this.peek(1).kind === TokenKind.Question && this.peek(2).kind === TokenKind.Identifier) {
                return true;
            }
            if (
                this.peek(1).kind === TokenKind.LBracket &&
                this.peek(2).kind === TokenKind.RBracket &&
                this.peek(3).kind === TokenKind.Identifier
            ) {
                return true;
            }
            if (this.peek(1).kind === TokenKind.LParen) {
                const close = this.matchingParen(this.pos + 1);
                if (close >= 0) {
                    let i = close + 1;
                    while (this.tokens[i]?.kind === TokenKind.Question) i++;
                    if (this.tokens[i]?.kind === TokenKind.Identifier) return true;
                }
            }
            return false;
        }

        if (this.at(TokenKind.KwSelf)) {
            return this.peek(1).kind === TokenKind.Identifier;
        }

        if (this.at(TokenKind.Identifier)) {
            const afterType = this.skipTypeTokens(this.pos);
            if (afterType < 0) return false;
            if (this.tokens[afterType]?.kind === TokenKind.Identifier) return true;
            if (
                this.tokens[afterType]?.kind === TokenKind.LBracket &&
                this.tokens[afterType + 1]?.kind === TokenKind.RBracket &&
                this.tokens[afterType + 2]?.kind === TokenKind.Identifier
            ) {
                return true;
            }
            // `Heap<T, Compare> = ...`: a generic type followed by `=` is a
            // declaration whose variable name is missing, not a comparison.
            if (this.tokens[afterType]?.kind === TokenKind.Equal) {
                for (let i = this.pos; i < afterType; i++) {
                    if (this.tokens[i].kind === TokenKind.Less) return true;
                }
            }
        }

        return false;
    }

    /** Skips a type starting at `index`; returns the index after it, or -1. */
    private skipTypeTokens(index: number): number {
        let i = index;
        const first = this.tokens[i];
        if (!first) return -1;
        let isTuple = false;
        if (BUILTIN_TYPES.has(first.kind) || CONTAINER_TYPES.has(first.kind)) {
            i++;
        } else if (first.kind === TokenKind.Identifier) {
            isTuple = first.value === "tuple";
            i++;
            while (
                this.tokens[i]?.kind === TokenKind.Dot &&
                this.tokens[i + 1]?.kind === TokenKind.Identifier
            ) {
                i += 2;
            }
        } else if (first.kind === TokenKind.KwSelf) {
            i++;
        } else {
            return -1;
        }

        if (this.tokens[i]?.kind === TokenKind.Less) {
            i = this.skipAngles(i);
            if (i < 0) return -1;
        } else if (isTuple && this.tokens[i]?.kind === TokenKind.LBracket) {
            let depth = 0;
            while (i < this.tokens.length) {
                const kind = this.tokens[i].kind;
                if (kind === TokenKind.LBracket) depth++;
                else if (kind === TokenKind.RBracket) depth--;
                else if (kind === TokenKind.EndOfFile) return -1;
                i++;
                if (depth === 0) break;
            }
            if (depth !== 0) return -1;
        }

        // Function type suffix `(A, B)` (only when followed by a name).
        if (
            this.tokens[i]?.kind === TokenKind.LParen &&
            (this.tokens[i + 1]?.kind === TokenKind.RParen ||
                this.tokens[i + 1]?.kind === TokenKind.Identifier ||
                (this.tokens[i + 1] && this.isTypeStart(this.tokens[i + 1])))
        ) {
            const close = this.matchingParen(i);
            if (close < 0) return -1;
            const after = this.tokens[close + 1];
            if (after && (after.kind === TokenKind.Identifier || after.kind === TokenKind.Question)) {
                i = close + 1;
            }
        }

        while (this.tokens[i]?.kind === TokenKind.LBracket && this.tokens[i + 1]?.kind === TokenKind.RBracket) {
            i += 2;
        }
        while (this.tokens[i]?.kind === TokenKind.Question) i++;
        return i;
    }

    private skipAngles(index: number): number {
        let depth = 0;
        let i = index;
        while (i < this.tokens.length) {
            const kind = this.tokens[i].kind;
            if (kind === TokenKind.Less) depth++;
            else if (kind === TokenKind.Greater) depth--;
            else if (kind === TokenKind.Shr) depth -= 2;
            else if (kind === TokenKind.EndOfFile) return -1;
            i++;
            if (depth <= 0) return depth === 0 ? i : -1;
        }
        return -1;
    }

    private matchingParen(index: number): number {
        if (this.tokens[index]?.kind !== TokenKind.LParen) return -1;
        let depth = 0;
        for (let i = index; i < this.tokens.length; i++) {
            const kind = this.tokens[i].kind;
            if (kind === TokenKind.LParen) depth++;
            else if (kind === TokenKind.RParen) {
                depth--;
                if (depth === 0) return i;
            } else if (kind === TokenKind.EndOfFile) return -1;
        }
        return -1;
    }

    private parseDeclaration(
        topLevel: boolean,
        attributes: Attribute[],
        isModify: boolean,
        templateParams: string[],
        access?: "public" | "private" | "protected",
        isAsync = false,
    ): Declaration | undefined {
        const startPos = this.pos;
        const isConst = this.match(TokenKind.KwConst);
        const type = this.parseType();
        if (!type) {
            this.error("Expected a type name");
            return undefined;
        }
        if (!this.at(TokenKind.Identifier)) {
            this.error(`Expected identifier after type '${type.name}'`);
            // The initializer is part of this malformed declaration. Skip it
            // instead of parsing `=` / `,` as separate statement errors.
            if (
                this.at(TokenKind.Equal) ||
                this.at(TokenKind.Comma) ||
                this.at(TokenKind.Semicolon)
            ) {
                let depth = 0;
                while (!this.at(TokenKind.EndOfFile)) {
                    const kind = this.current.kind;
                    if (
                        kind === TokenKind.LParen ||
                        kind === TokenKind.LBracket ||
                        kind === TokenKind.LBrace
                    ) {
                        depth++;
                    } else if (
                        kind === TokenKind.RParen ||
                        kind === TokenKind.RBracket ||
                        kind === TokenKind.RBrace
                    ) {
                        if (depth === 0) break;
                        depth--;
                    } else if (kind === TokenKind.Semicolon && depth === 0) {
                        this.advance();
                        break;
                    }
                    this.advance();
                }
            }
            return undefined;
        }
        const nameToken = this.advance();
        const name = nameToken.value;

        if (this.at(TokenKind.LParen)) {
            return this.parseFunctionRest(startPos, type, name, nameToken, attributes, {
                isModify,
                templateParams,
                access,
                isAsync,
                isStatic: false,
                isOverride: false,
                isAbstract: false,
                isConst: false,
                isPrototype: false,
            });
        }

        // Variable declaration (one or more declarators).
        const declarators: VariableDeclarator[] = [];
        declarators.push(this.parseDeclaratorRest(startPos, nameToken));
        while (this.match(TokenKind.Comma)) {
            if (!this.at(TokenKind.Identifier)) {
                this.error("Expected variable name after ','");
                break;
            }
            declarators.push(this.parseDeclaratorRest(startPos, this.advance()));
        }
        this.expect(TokenKind.Semicolon, "Expected ';' after variable declaration");
        const doc = this.docFor(this.tokens[startPos].start);
        const node: VariableDecl = this.mk<VariableDecl>(startPos, {
            kind: "variable",
            type,
            isConst,
            declarators,
            doc,
            attributes,
            isGlobal: topLevel,
            access,
        });
        return node;
    }

    private parseDeclaratorRest(startPos: number, nameToken: Token): VariableDeclarator {
        const accessors = this.atVariableAccessors() ? this.parseAccessors() : undefined;
        let constraint: Constraint | undefined;
        if (this.at(TokenKind.ArrowRight)) {
            constraint = this.parseConstraint();
        }
        let initializer: Expression | undefined;
        if (this.match(TokenKind.Equal)) {
            initializer = this.parseInitializer();
        }
        return this.mk<VariableDeclarator>(startPos, {
            kind: "declarator",
            name: nameToken.value,
            nameToken,
            initializer,
            constraint,
            accessors,
        });
    }

    /** True at `: read` / `: write` after a variable name (2.4.0). */
    private atVariableAccessors(): boolean {
        const next = this.peek(1);
        return (
            this.at(TokenKind.Colon) &&
            next.kind === TokenKind.Identifier &&
            (next.value === "read" || next.value === "write")
        );
    }

    private parseAccessors(): VariableAccessor[] {
        const result: VariableAccessor[] = [];
        this.advance(); // ':'
        for (;;) {
            const accessStart = this.pos;
            if (!this.at(TokenKind.Identifier)) {
                this.error("Expected 'read' or 'write' after ':'");
                break;
            }
            const token = this.advance();
            const accessor: "read" | "write" = token.value === "read" ? "read" : "write";
            let body: Block | undefined;
            if (this.at(TokenKind.LBrace)) body = this.parseBlock();
            result.push(
                this.mk<VariableAccessor>(accessStart, {
                    kind: "accessor",
                    accessor,
                    accessorToken: token,
                    body,
                }),
            );
            if (!this.match(TokenKind.Comma)) break;
        }
        return result;
    }

    /** 2.4.0 `friend hp : read;` / `friend * : read, write;` inside a class. */
    private parseFriendDeclaration(): void {
        const startPos = this.pos;
        this.advance(); // friend
        const names: { name: string; token?: Token }[] = [];
        if (this.at(TokenKind.Mul)) {
            this.advance();
            names.push({ name: "*" });
        } else {
            do {
                if (!this.at(TokenKind.Identifier)) {
                    this.error("Expected method name after 'friend'");
                    break;
                }
                const token = this.advance();
                names.push({ name: token.value, token });
            } while (this.match(TokenKind.Comma));
        }
        let read = true;
        let write = true;
        if (this.match(TokenKind.Colon)) {
            read = false;
            write = false;
            do {
                if (!this.at(TokenKind.Identifier)) {
                    this.error("Expected 'read' or 'write' after ':' in friend declaration");
                    break;
                }
                const permission = this.advance();
                if (permission.value === "read") read = true;
                else if (permission.value === "write") write = true;
                else this.error(`friend permission must be 'read' or 'write', got '${permission.value}'`);
            } while (this.match(TokenKind.Comma));
        }
        this.expect(TokenKind.Semicolon, "Expected ';' after friend declaration");
        const start = this.tokens[startPos].start;
        const end = this.prevEnd();
        for (const entry of names) {
            this.pendingFriends.push({ name: entry.name, nameToken: entry.token, read, write, start, end });
        }
    }
    private parseConstraint(): Constraint {
        const startPos = this.pos;
        this.expect(TokenKind.ArrowRight, "Expected '->'");
        const first = this.parseConstraintItem(startPos);
        const extra: Constraint[] = [];
        while (this.match(TokenKind.Amp)) {
            extra.push(this.parseConstraintItem(startPos));
        }
        first.extra = extra;
        return first;
    }

    private parseConstraintItem(startPos: number): Constraint {
        const classNameTokens: Token[] = [];
        let className = "";
        while (this.at(TokenKind.Identifier)) {
            const token = this.advance();
            classNameTokens.push(token);
            className += className ? "." + token.value : token.value;
            if (!this.at(TokenKind.Dot)) break;
            this.advance();
        }
        const args: Expression[] = [];
        if (this.match(TokenKind.LBracket)) {
            if (!this.at(TokenKind.RBracket)) {
                do {
                    const arg = this.parseExpression();
                    if (arg) args.push(arg);
                } while (this.match(TokenKind.Comma));
            }
            this.expect(TokenKind.RBracket, "Expected ']' after constraint arguments");
        }
        return this.mk<Constraint>(startPos, {
            kind: "constraint",
            className,
            classNameTokens,
            args,
            extra: [],
        });
    }

    private parseInitializer(): Expression | undefined {
        // `(...) =>` is a lambda; parseArgument handles the detection.
        if (this.at(TokenKind.LParen)) {
            const close = this.matchingParen(this.pos);
            if (close > 0 && this.tokens[close + 1]?.kind === TokenKind.Arrow) {
                return this.parseArgument()?.value;
            }
        }
        return this.parseExpression();
    }

    private parseFunctionRest(
        startPos: number,
        returnType: TypeRef | undefined,
        name: string,
        nameToken: Token,
        attributes: Attribute[],
        options: {
            isModify: boolean;
            templateParams: string[];
            access: "public" | "private" | "protected" | "friend" | undefined;
            isAsync?: boolean;
            isStatic: boolean;
            isOverride: boolean;
            isAbstract: boolean;
            isConst: boolean;
            isPrototype: boolean;
        },
    ): FunctionDecl {
        const params = this.parseParamList();
        let subscribesTo: Token[] | undefined;
        if (this.at(TokenKind.Colon)) {
            this.advance();
            subscribesTo = [];
            if (this.at(TokenKind.Identifier) || this.at(TokenKind.KwSelf) || this.at(TokenKind.KwSuper)) {
                subscribesTo.push(this.advance());
                while (this.at(TokenKind.Dot) && this.peek(1).kind === TokenKind.Identifier) {
                    this.advance();
                    subscribesTo.push(this.advance());
                }
            } else {
                this.error("Expected signal name after ':'");
            }
        }

        let isConst = false;
        if (this.match(TokenKind.KwConst)) isConst = true;

        let body: Block | undefined;
        let isPrototype = false;
        if (this.match(TokenKind.Semicolon)) {
            isPrototype = true;
        } else if (this.at(TokenKind.LBrace)) {
            body = this.parseBlock();
        } else if (this.at(TokenKind.KwReturn)) {
            // 2.3.0 expression body: `public int add(int x) return x + 1;`
            // It is stored as a one-statement block so every consumer keeps
            // working unchanged.
            const blockStart = this.pos;
            const returnStart = this.pos;
            this.advance(); // return
            const expression = this.parseExpression();
            this.match(TokenKind.Semicolon);
            const statement = this.mk<ReturnStatement>(returnStart, { kind: "return", expression });
            body = this.mk<Block>(blockStart, { kind: "block", statements: [statement] });
        } else {
            this.error("Expected '{' or ';' after function declaration");
        }

        const doc = this.docFor(this.tokens[startPos].start);
        const isConstructor = name === "_init_";
        const node = this.mk<FunctionDecl>(startPos, {
            kind: isConstructor ? "constructor" : "function",
            returnType,
            name,
            nameToken,
            params,
            body,
            doc,
            attributes,
            access: options.access,
            isStatic: options.isStatic,
            isOverride: options.isOverride,
            isAbstract: options.isAbstract,
            isConst: options.isConst || isConst,
            isAsync: options.isAsync === true,
            subscribesTo,
            typeParams: options.templateParams,
            isPrototype,
        });
        return node;
    }

    private parseParamList(): Param[] {
        const params: Param[] = [];
        if (!this.expect(TokenKind.LParen, "Expected '(' to start parameter list")) return params;
        let namedOnly = false;
        let positionalOnly = false;
        while (!this.at(TokenKind.RParen) && !this.at(TokenKind.EndOfFile)) {
            if (this.at(TokenKind.Div)) {
                this.advance();
                this.match(TokenKind.Comma);
                for (const p of params) p.positionalOnly = true;
                continue;
            }
            if (this.at(TokenKind.Mul) && (this.peek(1).kind === TokenKind.Comma || this.peek(1).kind === TokenKind.RParen)) {
                this.advance();
                this.match(TokenKind.Comma);
                namedOnly = true;
                continue;
            }
            const startPos = this.pos;
            const isRest = this.match(TokenKind.Mul);
            let isRef = false;
            let isConst = false;
            if (this.at(TokenKind.Amp) || this.at(TokenKind.KwRef)) {
                isRef = true;
                this.advance();
            }
            if (this.at(TokenKind.KwConst)) {
                isConst = true;
                this.advance();
            }
            const type = this.parseType();
            if (!type) {
                this.error("Expected parameter type");
                break;
            }
            if (this.at(TokenKind.Amp) || this.at(TokenKind.KwRef)) {
                isRef = true;
                this.advance();
            }
            const nameToken = this.current;
            if (!this.at(TokenKind.Identifier)) {
                this.error("Expected parameter name");
                break;
            }
            this.advance();
            if (this.at(TokenKind.ArrowRight)) this.parseConstraint();
            let defaultValue: Expression | undefined;
            if (this.match(TokenKind.Equal)) defaultValue = this.parseExpression();
            params.push(
                this.mk<Param>(startPos, {
                    kind: "param",
                    type,
                    name: nameToken.value,
                    nameToken,
                    defaultValue,
                    isRef,
                    isConst,
                    isRest,
                    positionalOnly,
                    namedOnly,
                }),
            );
            if (!this.match(TokenKind.Comma)) break;
        }
        this.expect(TokenKind.RParen, "Expected ')' to close parameter list");
        return params;
    }

    private parseType(allowFunctionType = true): TypeRef | undefined {
        if (!this.enterNesting()) return undefined;
        try {
            return this.parseTypeInner(allowFunctionType);
        } finally {
            this.depth--;
        }
    }

    private parseTypeInner(allowFunctionType: boolean): TypeRef | undefined {
        const startPos = this.pos;
        const first = this.current;
        let name = "";
        let segments: string[] = [];
        const segmentTokens: Token[] = [];

        if (BUILTIN_TYPES.has(first.kind) || CONTAINER_TYPES.has(first.kind) || first.kind === TokenKind.KwSelf) {
            this.advance();
            name = first.value;
            segments = [first.value];
            segmentTokens.push(first);
        } else if (first.kind === TokenKind.Identifier) {
            this.advance();
            segmentTokens.push(first);
            segments.push(first.value);
            name = first.value;
            while (this.at(TokenKind.Dot) && this.peek(1).kind === TokenKind.Identifier) {
                this.advance();
                const segment = this.advance();
                segmentTokens.push(segment);
                segments.push(segment.value);
                name += "." + segment.value;
            }
        } else {
            return undefined;
        }

        const args: TypeRef[] = [];
        if (name === "tuple" && this.at(TokenKind.LBracket)) {
            // Vox 2.0+ allows `tuple[A, B]` as well as `tuple<A, B>`.
            this.advance();
            const arg = this.parseType();
            if (arg) args.push(arg);
            while (this.match(TokenKind.Comma)) {
                const next = this.parseType();
                if (!next) break;
                args.push(next);
            }
            this.expect(TokenKind.RBracket, "Expected ']' after tuple element types");
        } else if (this.at(TokenKind.Less)) {
            this.advance();
            // `new Box<>()` — empty generic arguments are inferred (2.2.0).
            if (!this.at(TokenKind.Greater) && !this.at(TokenKind.Shr)) {
                const arg = this.parseType();
                if (arg) args.push(arg);
                else this.error("Expected type argument");
                while (this.match(TokenKind.Comma)) {
                    const next = this.parseType();
                    if (next) args.push(next);
                    else break;
                }
            }
            if (this.at(TokenKind.Greater)) this.advance();
            else this.eatGreater();
        }

        // Function type: `T(A, B)`. In 2.2.0+ a function type is a legal type
        // argument (`List<void(Window)>`), so the closing `)` may be followed by
        // a generic delimiter instead of a declarator name. `(Foo)(x)` is a cast,
        // not a function type, so the parenthesised part must also look like a
        // parameter type list.
        if (allowFunctionType && this.at(TokenKind.LParen)) {
            const close = this.matchingParen(this.pos);
            const after = close > 0 ? this.tokens[close + 1] : undefined;
            if (
                close > 0 &&
                after &&
                isFunctionTypeFollower(after.kind) &&
                this.functionTypeAhead(this.pos)
            ) {
                this.advance();
                while (!this.at(TokenKind.RParen) && !this.at(TokenKind.EndOfFile)) {
                    const paramType = this.parseType();
                    if (paramType) args.push(paramType);
                    else this.advance();
                    if (this.at(TokenKind.Identifier)) this.advance();
                    if (!this.match(TokenKind.Comma)) break;
                }
                this.match(TokenKind.RParen);
            }
        }

        let nullable = false;
        while (this.match(TokenKind.Question)) nullable = true;

        // `T[]` array suffix.
        while (this.at(TokenKind.LBracket) && this.peek(1).kind === TokenKind.RBracket) {
            this.advance();
            this.advance();
            // Copy `args` so the inner node never aliases the array we mutate.
            const inner: TypeRef = this.mk<TypeRef>(startPos, {
                kind: "type",
                name,
                segments,
                segmentTokens,
                args: [...args],
                nullable,
                nameToken: segmentTokens[segmentTokens.length - 1],
            });
            name = "List";
            segments = ["List"];
            segmentTokens.length = 0;
            args.length = 0;
            args.push(inner);
            nullable = false;
        }

        return this.mk<TypeRef>(startPos, {
            kind: "type",
            name,
            segments,
            segmentTokens,
            args,
            nullable,
            nameToken: segmentTokens[segmentTokens.length - 1],
        });
    }

    // ------------------------------------------------------------------
    // Classes
    // ------------------------------------------------------------------

    private parseClass(
        attributes: Attribute[],
        options: {
            isInterface: boolean;
            isAppend: boolean;
            isCanAppend: boolean;
            isAbstract: boolean;
            templateParams: string[];
            access?: "public" | "private" | "protected";
        },
    ): ClassDecl {
        const startPos = this.pos;
        const classKind: "class" | "struct" | "interface" = options.isInterface
            ? "interface"
            : this.at(TokenKind.KwStruct)
              ? "struct"
              : "class";
        this.advance(); // class / struct / interface
        const nameToken = this.current;
        let name = "";
        if (this.at(TokenKind.Identifier)) {
            name = this.advance().value;
        } else {
            this.error("Expected class name");
        }

        const bases: TypeRef[] = [];
        if (this.match(TokenKind.LParen)) {
            if (!this.at(TokenKind.RParen)) {
                do {
                    const base = this.parseType();
                    if (base) bases.push(base);
                    else this.advance();
                } while (this.match(TokenKind.Comma));
            }
            this.expect(TokenKind.RParen, "Expected ')' after base classes");
        }

        const members: ClassMember[] = [];
        const friendMark = this.pendingFriends.length;
        if (this.expect(TokenKind.LBrace, "Expected '{' to open class body")) {
            while (!this.at(TokenKind.RBrace) && !this.at(TokenKind.EndOfFile)) {
                const before = this.pos;
                const member = this.parseClassMember();
                if (member) members.push(member);
                if (this.pos === before) this.advance();
            }
            this.expect(TokenKind.RBrace, "Expected '}' to close class body");
        }
        const friends = this.pendingFriends.splice(friendMark);

        const doc = this.docFor(this.tokens[startPos].start);
        return this.mk<ClassDecl>(startPos, {
            kind: "class",
            classKind,
            name,
            nameToken,
            bases,
            members,
            doc,
            attributes,
            access: options.access,
            isAbstract: options.isAbstract,
            isAppend: options.isAppend,
            isCanAppend: options.isCanAppend,
            typeParams: options.templateParams,
            friends: friends.length > 0 ? friends : undefined,
        });
    }

    private parseClassMember(): ClassMember | undefined {
        if (!this.enterNesting()) {
            if (!this.at(TokenKind.EndOfFile)) this.advance();
            return undefined;
        }
        try {
            return this.parseClassMemberInner();
        } finally {
            this.depth--;
        }
    }

    private parseClassMemberInner(): ClassMember | undefined {
        // `friend ...;` / `friend hp : read, write;`
        if (this.at(TokenKind.KwFriend)) {
            this.parseFriendDeclaration();
            return undefined;
        }

        const attributes = this.at(TokenKind.At) ? this.parseAttributes() : [];
        let access: "public" | "private" | "protected" | undefined;
        while (this.atAny(TokenKind.KwPublic, TokenKind.KwPrivate, TokenKind.KwProtected)) {
            access = this.advance().value as "public" | "private" | "protected";
        }
        // 2.4.0: `friend hp : read;` — permission for Append classes.
        if (this.at(TokenKind.KwFriend)) {
            this.parseFriendDeclaration();
            return undefined;
        }
        // 2.2.0: `public async Task<T> f()` / `public async T f()`.
        let isAsync = false;
        if (this.at(TokenKind.KwAsync)) {
            isAsync = true;
            this.advance();
        }

        const templateParams = this.parseTemplatePrefix();

        // A nested `abstract class` declares its own modifier.
        let isAbstractClass = false;
        const afterAbstract = this.tokens[this.pos + 1];
        if (
            this.at(TokenKind.KwAbstract) &&
            afterAbstract &&
            (afterAbstract.kind === TokenKind.KwClass ||
                afterAbstract.kind === TokenKind.KwStruct ||
                afterAbstract.kind === TokenKind.KwInterface)
        ) {
            this.advance();
            isAbstractClass = true;
        }

        if (this.at(TokenKind.KwSignal)) {
            const signal = this.parseSignal();
            return signal;
        }
        if (this.at(TokenKind.KwClass) || this.at(TokenKind.KwStruct)) {
            return this.parseClass(attributes, {
                isInterface: false,
                isAppend: false,
                isCanAppend: false,
                isAbstract: isAbstractClass,
                templateParams,
                access,
            });
        }
        if (this.at(TokenKind.KwInterface)) {
            return this.parseClass(attributes, {
                isInterface: true,
                isAppend: false,
                isCanAppend: false,
                isAbstract: isAbstractClass,
                templateParams,
                access,
            });
        }
        if (this.at(TokenKind.KwEnum)) return this.parseEnum(attributes);

        const startPos = this.pos;
        let isStatic = false;
        let isOverride = false;
        let isAbstract = false;
        let isConst = false;
        let isWeak = false;
        while (
            this.at(TokenKind.KwStatic) ||
            this.at(TokenKind.KwOverride) ||
            this.at(TokenKind.KwAbstract) ||
            this.at(TokenKind.KwWeak) ||
            this.at(TokenKind.KwConst)
        ) {
            if (this.match(TokenKind.KwStatic)) isStatic = true;
            else if (this.match(TokenKind.KwOverride)) isOverride = true;
            else if (this.match(TokenKind.KwAbstract)) isAbstract = true;
            else if (this.match(TokenKind.KwWeak)) isWeak = true;
            else if (this.match(TokenKind.KwConst)) isConst = true;
        }

        // Optional return type: it exists only when it is followed by a name.
        let returnType: TypeRef | undefined;
        const typeEnd = this.current.kind === TokenKind.KwSelf ? -2 : this.skipTypeTokens(this.pos);
        if (typeEnd === -2) {
            const selfToken = this.advance();
            returnType = this.mk<TypeRef>(startPos, {
                kind: "type",
                name: "self",
                segments: ["self"],
                segmentTokens: [selfToken],
                args: [],
                nullable: false,
                nameToken: selfToken,
            });
        } else if (typeEnd > 0) {
            const after = this.tokens[typeEnd];
            if (after && (after.kind === TokenKind.Identifier || after.kind === TokenKind.LParen)) {
                returnType = this.parseType();
            }
        }

        if (!this.at(TokenKind.Identifier)) {
            this.error("Expected member name in class body");
            return undefined;
        }
        const nameToken = this.advance();

        if (this.at(TokenKind.LParen)) {
            return this.parseFunctionRest(startPos, returnType, nameToken.value, nameToken, attributes, {
                isModify: false,
                templateParams,
                access,
                isAsync,
                isStatic,
                isOverride,
                isAbstract,
                isConst,
                isPrototype: false,
            });
        }

        // Field declaration(s).
        const declarators: VariableDeclarator[] = [this.parseDeclaratorRest(startPos, nameToken)];
        while (this.match(TokenKind.Comma)) {
            if (!this.at(TokenKind.Identifier)) {
                this.error("Expected field name after ','");
                break;
            }
            declarators.push(this.parseDeclaratorRest(startPos, this.advance()));
        }
        this.expect(TokenKind.Semicolon, "Expected ';' after field declaration");
        const doc = this.docFor(this.tokens[startPos].start);
        const field: FieldDecl = this.mk<FieldDecl>(startPos, {
            kind: "field",
            type: returnType,
            isConst,
            declarators,
            doc,
            attributes,
            isGlobal: false,
            access,
            isStatic,
            isWeak,
            isOverride,
            isAbstract,
            isFriend: false,
        });
        return field;
    }

    private parseEnum(attributes: Attribute[]): EnumDecl {
        const startPos = this.pos;
        this.advance(); // enum
        const nameToken = this.current;
        let name = "";
        if (this.at(TokenKind.Identifier)) name = this.advance().value;
        else this.error("Expected enum name after 'enum'");
        const members: EnumMember[] = [];
        if (this.expect(TokenKind.LBrace, "Expected '{' after enum name")) {
            while (!this.at(TokenKind.RBrace) && !this.at(TokenKind.EndOfFile)) {
                const memberStart = this.pos;
                if (!this.at(TokenKind.Identifier)) {
                    this.error("Expected enum member name");
                    this.advance();
                    continue;
                }
                const memberName = this.advance();
                let initializer: Expression | undefined;
                if (this.match(TokenKind.Equal)) initializer = this.parseExpression();
                members.push(
                    this.mk<EnumMember>(memberStart, {
                        kind: "enumMember",
                        name: memberName.value,
                        nameToken: memberName,
                        initializer,
                    }),
                );
                if (!this.match(TokenKind.Comma)) break;
            }
            this.expect(TokenKind.RBrace, "Expected '}' to close enum");
        }
        this.match(TokenKind.Semicolon);
        const doc = this.docFor(this.tokens[startPos].start);
        return this.mk<EnumDecl>(startPos, {
            kind: "enum",
            name,
            nameToken,
            members,
            doc,
            attributes,
            access: undefined,
        });
    }

    // ------------------------------------------------------------------
    // Statements
    // ------------------------------------------------------------------

    private parseBlock(): Block {
        const startPos = this.pos;
        const statements: Statement[] = [];
        this.expect(TokenKind.LBrace, "Expected '{'");
        while (!this.at(TokenKind.RBrace) && !this.at(TokenKind.EndOfFile)) {
            const before = this.pos;
            const statement = this.parseStatement();
            if (statement) statements.push(statement);
            if (this.pos === before) {
                this.error(`Unexpected token ${describe(this.current)}`);
                this.advance();
            }
        }
        this.expect(TokenKind.RBrace, "Expected '}'");
        return this.mk<Block>(startPos, { kind: "block", statements });
    }

    private parseStatement(): Statement | undefined {
        if (!this.enterNesting()) {
            if (!this.at(TokenKind.EndOfFile)) this.advance();
            return undefined;
        }
        try {
            return this.parseStatementInner();
        } finally {
            this.depth--;
        }
    }

    private parseStatementInner(): Statement | undefined {
        switch (this.current.kind) {
            case TokenKind.KwReturn:
                return this.parseReturn();
            case TokenKind.KwRaise:
                return this.parseRaise();
            case TokenKind.KwFor:
                return this.parseFor();
            case TokenKind.KwForeach:
                return this.parseForeach();
            case TokenKind.KwIf:
                return this.parseIf();
            case TokenKind.KwWhile:
                return this.parseWhile();
            case TokenKind.KwDo:
                return this.parseDoWhile();
            case TokenKind.KwTry:
                return this.parseTry();
            case TokenKind.KwSwitch:
                return this.parseSwitch();
            case TokenKind.KwWith:
                return this.parseWith();
            case TokenKind.KwBreak: {
                const startPos = this.pos;
                this.advance();
                this.match(TokenKind.Semicolon);
                return this.mk<BreakStatement>(startPos, { kind: "break" });
            }
            case TokenKind.KwContinue: {
                const startPos = this.pos;
                this.advance();
                this.match(TokenKind.Semicolon);
                return this.mk<ContinueStatement>(startPos, { kind: "continue" });
            }
            case TokenKind.LBrace:
                return this.parseBlock();
            case TokenKind.At: {
                const attributes = this.parseAttributes();
                return this.parseAfterAttributes(attributes);
            }
            default:
                break;
        }

        if (this.startsNestedFunction()) {
            return this.parseNestedFunction();
        }
        if (this.startsDeclaration()) {
            const declaration = this.parseDeclaration(false, [], false, []);
            return declaration as Statement | undefined;
        }
        if (
            this.at(TokenKind.Identifier) ||
            this.at(TokenKind.KwSelf) ||
            this.at(TokenKind.KwSuper) ||
            this.at(TokenKind.KwOther) ||
            this.at(TokenKind.KwNew) ||
            this.at(TokenKind.KwAwait) ||
            this.at(TokenKind.KwDelete)
        ) {
            return this.parseExpressionStatement();
        }
        if (this.at(TokenKind.KwTypeof) || this.at(TokenKind.KwList) || this.at(TokenKind.KwDict)) {
            return this.parseExpressionStatement();
        }
        if (this.atAny(TokenKind.Number, TokenKind.Float, TokenKind.String, TokenKind.Char, TokenKind.InterpolatedString)) {
            return this.parseExpressionStatement();
        }
        if (this.at(TokenKind.EndOfFile) || this.at(TokenKind.RBrace)) return undefined;

        this.error(`Expected a statement but found ${describe(this.current)}`);
        this.advance();
        return undefined;
    }

    private parseReturn(): ReturnStatement {
        const startPos = this.pos;
        this.advance();
        let expression: Expression | undefined;
        if (!this.at(TokenKind.Semicolon)) expression = this.parseExpression();
        this.match(TokenKind.Semicolon);
        return this.mk<ReturnStatement>(startPos, { kind: "return", expression });
    }

    private parseRaise(): RaiseStatement {
        const startPos = this.pos;
        this.advance();
        const expression = this.parseExpression();
        this.match(TokenKind.Semicolon);
        return this.mk<RaiseStatement>(startPos, {
            kind: "raise",
            expression: expression ?? this.errorExpression(startPos),
        });
    }

    private parseIf(): IfStatement {
        // `else if` chains are parsed as a loop: a generated dispatch table can
        // hold hundreds of branches, and one stack frame per branch would be a
        // crash waiting to happen.
        const startPos = this.pos;
        const chain: IfStatement[] = [];
        let branchStart = startPos;
        for (;;) {
            this.advance(); // `if`
            const condition = this.parseParenthesizedCondition("if");
            const then = this.parseBody();
            const node = this.mk<IfStatement>(branchStart, {
                kind: "if",
                condition: condition ?? this.errorExpression(branchStart),
                then: then ?? this.emptyBlock(),
                else: undefined,
            });
            chain.push(node);
            if (!this.match(TokenKind.KwElse)) break;
            if (!this.at(TokenKind.KwIf)) {
                node.else = this.parseBody();
                break;
            }
            branchStart = this.pos;
        }
        // Each node was created before its `else` branch existed, so the ends
        // are patched from the innermost branch outwards.
        for (let index = chain.length - 1; index >= 0; index--) {
            const node = chain[index];
            if (index > 0) chain[index - 1].else = node;
            const branchEnd = node.else ? node.else.end : node.then.end;
            node.end = Math.max(node.end, branchEnd);
        }
        return chain[0];
    }

    private parseWhile(): WhileStatement {
        const startPos = this.pos;
        this.advance();
        const condition = this.parseParenthesizedCondition("while");
        const body = this.parseBody();
        return this.mk<WhileStatement>(startPos, {
            kind: "while",
            condition: condition ?? this.errorExpression(startPos),
            body: body ?? this.emptyBlock(),
        });
    }

    private parseDoWhile(): DoWhileStatement {
        const startPos = this.pos;
        this.advance();
        const body = this.parseBody();
        this.expect(TokenKind.KwWhile, "Expected 'while' after do body");
        const condition = this.parseParenthesizedCondition("while");
        this.match(TokenKind.Semicolon);
        return this.mk<DoWhileStatement>(startPos, {
            kind: "doWhile",
            body: body ?? this.emptyBlock(),
            condition: condition ?? this.errorExpression(startPos),
        });
    }

    private parseFor(): ForStatement {
        const startPos = this.pos;
        this.advance(); // for
        this.expect(TokenKind.LParen, "Expected '(' after 'for'");

        let initializer: Statement | undefined;
        if (!this.at(TokenKind.Semicolon)) {
            if (this.startsDeclaration()) {
                initializer = this.parseDeclaration(false, [], false, []) as Statement | undefined;
            } else {
                initializer = this.parseSimpleStatement();
            }
        }
        this.match(TokenKind.Semicolon);

        let condition: Expression | undefined;
        if (!this.at(TokenKind.Semicolon)) condition = this.parseExpression();
        this.match(TokenKind.Semicolon);

        let update: Expression | undefined;
        if (!this.at(TokenKind.RParen)) update = this.parseAssignmentExpressionOnly();

        this.expect(TokenKind.RParen, "Expected ')' to close for header");
        const body = this.parseBody();
        return this.mk<ForStatement>(startPos, {
            kind: "for",
            initializer,
            condition,
            update,
            body: body ?? this.emptyBlock(),
        });
    }

    private parseForeach(): ForeachStatement {
        const startPos = this.pos;
        this.advance(); // foreach
        this.expect(TokenKind.LParen, "Expected '(' after 'foreach'");
        const variables: ForeachVariable[] = [];
        while (!this.at(TokenKind.Semicolon) && !this.at(TokenKind.RParen) && !this.at(TokenKind.EndOfFile)) {
            const variableStart = this.pos;
            const type = this.parseType();
            const nameToken = this.current;
            if (!this.at(TokenKind.Identifier)) {
                this.error("Expected foreach variable name");
                this.advance();
                break;
            }
            this.advance();
            variables.push(
                this.mk<ForeachVariable>(variableStart, {
                    kind: "foreachVariable",
                    type,
                    name: nameToken.value,
                    nameToken,
                }),
            );
            if (!this.match(TokenKind.Comma)) break;
        }
        this.expect(TokenKind.Semicolon, "Expected ';' after foreach variables");
        const iterables: Expression[] = [];
        while (!this.at(TokenKind.RParen) && !this.at(TokenKind.EndOfFile)) {
            const iterable = this.parseExpression();
            if (iterable) iterables.push(iterable);
            if (!this.match(TokenKind.Comma)) break;
        }
        this.expect(TokenKind.RParen, "Expected ')' to close foreach header");
        const body = this.parseBody();
        return this.mk<ForeachStatement>(startPos, {
            kind: "foreach",
            variables,
            iterables,
            body: body ?? this.emptyBlock(),
        });
    }

    private parseSwitch(): SwitchStatement {
        const startPos = this.pos;
        this.advance(); // switch
        this.expect(TokenKind.LParen, "Expected '(' after 'switch'");
        const expression = this.parseExpression();
        this.expect(TokenKind.RParen, "Expected ')' after switch expression");
        this.expect(TokenKind.LBrace, "Expected '{' after switch header");

        const cases: SwitchCase[] = [];
        while (!this.at(TokenKind.RBrace) && !this.at(TokenKind.EndOfFile)) {
            const caseStart = this.pos;
            let isDefault = false;
            let value: Expression | undefined;
            if (this.match(TokenKind.KwCase)) {
                value = this.parseExpression();
            } else if (this.at(TokenKind.KwDefault)) {
                isDefault = true;
                this.advance();
            } else {
                this.error("Expected 'case' or 'default' in switch body");
                this.advance();
                continue;
            }

            let guard: Expression | undefined;
            let typeGuard: TypeRef | undefined;
            if (this.at(TokenKind.Identifier) && this.current.value === "when") {
                this.advance();
                const typeEnd = this.skipTypeTokens(this.pos);
                const after = typeEnd > 0 ? this.tokens[typeEnd] : undefined;
                if (
                    (this.isTypeStart(this.current) && after && after.kind === TokenKind.Colon) ||
                    (this.isTypeStart(this.current) &&
                        after &&
                        (after.kind === TokenKind.AmpAmp || after.kind === TokenKind.PipePipe))
                ) {
                    typeGuard = this.parseType();
                    while (this.atAny(TokenKind.AmpAmp, TokenKind.PipePipe)) {
                        const op = this.advance();
                        const right = this.parseExpression();
                        if (guard && right) {
                            guard = this.mk<BinaryExpression>(caseStart, {
                                kind: "binary",
                                operator: op.text,
                                left: guard,
                                right,
                            });
                        } else {
                            guard = right;
                        }
                    }
                } else {
                    guard = this.parseExpression();
                }
            }
            this.expect(TokenKind.Colon, "Expected ':' after case label");

            const bodyStatements: Statement[] = [];
            while (
                !this.at(TokenKind.KwCase) &&
                !this.at(TokenKind.KwDefault) &&
                !this.at(TokenKind.RBrace) &&
                !this.at(TokenKind.EndOfFile)
            ) {
                const before = this.pos;
                const statement = this.parseStatement();
                if (statement) bodyStatements.push(statement);
                if (this.pos === before) this.advance();
            }
            const body = this.mk<Block>(caseStart, { kind: "block", statements: bodyStatements });
            cases.push(
                this.mk<SwitchCase>(caseStart, {
                    kind: "case",
                    isDefault,
                    value,
                    guard,
                    typeGuard,
                    body,
                }),
            );
        }
        this.expect(TokenKind.RBrace, "Expected '}' to close switch");
        return this.mk<SwitchStatement>(startPos, {
            kind: "switch",
            expression: expression ?? this.errorExpression(startPos),
            cases,
        });
    }

    private parseTry(): TryStatement {
        const startPos = this.pos;
        this.advance(); // try
        const body = this.parseBlock();
        const catches: CatchClause[] = [];
        while (this.at(TokenKind.KwCatch)) {
            const catchStart = this.pos;
            this.advance();
            let type: TypeRef | undefined;
            let name: string | undefined;
            let nameToken: Token | undefined;
            if (this.match(TokenKind.LParen)) {
                type = this.parseType();
                if (this.at(TokenKind.Identifier)) {
                    nameToken = this.advance();
                    name = nameToken.value;
                }
                this.expect(TokenKind.RParen, "Expected ')' after catch parameter");
            }
            const catchBody = this.parseBlock();
            catches.push(
                this.mk<CatchClause>(catchStart, {
                    kind: "catch",
                    type,
                    name,
                    nameToken,
                    body: catchBody,
                }),
            );
        }
        let finallyBody: Block | undefined;
        if (this.match(TokenKind.KwFinally)) finallyBody = this.parseBlock();
        return this.mk<TryStatement>(startPos, { kind: "try", body, catches, finallyBody });
    }

    private parseWith(): WithStatement {
        const startPos = this.pos;
        this.advance(); // with
        this.expect(TokenKind.LParen, "Expected '(' after 'with'");
        const expression = this.parseExpression();
        this.expect(TokenKind.RParen, "Expected ')' after with expression");
        const body = this.parseBlock();
        return this.mk<WithStatement>(startPos, {
            kind: "with",
            expression: expression ?? this.errorExpression(startPos),
            body,
        });
    }

    private parseNestedFunction(): NestedFunctionStatement {
        const startPos = this.pos;
        const type = this.parseType();
        const nameToken = this.current;
        const name = this.at(TokenKind.Identifier) ? this.advance().value : "";
        if (!name) this.error("Expected function name");
        const declaration = this.parseFunctionRest(
            startPos,
            type,
            name,
            nameToken,
            [],
            {
                isModify: false,
                templateParams: [],
                access: undefined,
                isStatic: false,
                isOverride: false,
                isAbstract: false,
                isConst: false,
                isPrototype: false,
            },
        );
        return this.mk<NestedFunctionStatement>(startPos, { kind: "nestedFunction", declaration });
    }

    private startsNestedFunction(): boolean {
        if (!this.isTypeStart()) return false;
        const afterType = this.skipTypeTokens(this.pos);
        if (afterType < 0) return false;
        return (
            this.tokens[afterType]?.kind === TokenKind.Identifier &&
            this.tokens[afterType + 1]?.kind === TokenKind.LParen
        );
    }

    private parseAssignmentExpressionOnly(): Expression | undefined {
        const startPos = this.pos;
        const expression = this.parseExpression();
        if (!expression) return undefined;
        if (this.atAny(...ASSIGNMENT_OPS)) {
            const op = this.advance();
            const value = this.parseExpression();
            return this.mk<AssignmentExpression>(startPos, {
                kind: "assignment",
                operator: op.text,
                target: expression,
                value: value ?? this.errorExpression(startPos),
            });
        }
        return expression;
    }

    private parseBody(): Statement | undefined {
        if (this.at(TokenKind.LBrace)) return this.parseBlock();
        return this.parseStatement();
    }

    private parseParenthesizedCondition(keyword: string): Expression | undefined {
        if (!this.match(TokenKind.LParen)) {
            this.error(`Expected '(' after '${keyword}'`);
            // Continue with the condition so the following block is not
            // reparsed as separate statements.
            return this.parseExpression();
        }
        const expression = this.parseExpression();
        this.expect(TokenKind.RParen, "Expected ')' after condition");
        return expression;
    }

    private parseSimpleStatement(): Statement | undefined {
        const startPos = this.pos;
        const expression = this.parseExpression();
        if (!expression) return undefined;
        if (this.atAny(...ASSIGNMENT_OPS)) {
            const op = this.advance();
            const value = this.parseExpression();
            const assignment = this.mk<AssignmentExpression>(startPos, {
                kind: "assignment",
                operator: op.text,
                target: expression,
                value: value ?? this.errorExpression(startPos),
            });
            return this.mk<ExpressionStatement>(startPos, {
                kind: "expressionStatement",
                expression: assignment,
            });
        }
        if (this.atAny(TokenKind.PlusPlus, TokenKind.SubSub)) {
            const op = this.advance();
            const postfix = this.mk<PostfixExpression>(startPos, {
                kind: "postfix",
                operator: op.kind === TokenKind.PlusPlus ? "++" : "--",
                operand: expression,
            });
            return this.mk<ExpressionStatement>(startPos, {
                kind: "expressionStatement",
                expression: postfix,
            });
        }
        return this.mk<ExpressionStatement>(startPos, { kind: "expressionStatement", expression });
    }

    private parseExpressionStatement(): Statement | undefined {
        const statement = this.parseSimpleStatement();
        if (!statement) return undefined;
        this.expect(
            TokenKind.Semicolon,
            "Expected ';' at the end of this statement (did you forget a ';' at the end of the previous line?)",
        );
        return statement;
    }

    // ------------------------------------------------------------------
    // Expressions
    // ------------------------------------------------------------------

    private parseExpression(): Expression | undefined {
        if (!this.enterNesting()) return undefined;
        try {
            return this.parseExpressionInner();
        } finally {
            this.depth--;
        }
    }

    private parseExpressionInner(): Expression | undefined {
        const condition = this.parsePipePipe();
        if (!condition) return undefined;
        let result: Expression = condition;
        while (this.at(TokenKind.NullCoalescing)) {
            const op = this.advance();
            const right = this.parsePipePipe();
            if (!right) break;
            result = this.mkAt<Expression>(startPosOf(result), {
                kind: "nullCoalesce",
                left: result,
                right,
            });
            void op;
        }
        if (this.at(TokenKind.Question)) {
            this.advance();
            const whenTrue = this.parseExpression();
            this.expect(TokenKind.Colon, "Expected ':' in ternary expression");
            const whenFalse = this.parseExpression();
            if (whenTrue && whenFalse) {
                result = this.mkAt<TernaryExpression>(startPosOf(result), {
                    kind: "ternary",
                    condition: result,
                    whenTrue,
                    whenFalse,
                });
            }
        }
        return result;
    }

    private parsePipePipe(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parseAmpAmp(),
            new Set([TokenKind.PipePipe]),
        );
    }

    private parseAmpAmp(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parsePipe(),
            new Set([TokenKind.AmpAmp]),
        );
    }

    private parsePipe(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parseCaret(),
            new Set([TokenKind.Pipe]),
        );
    }

    private parseCaret(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parseAmp(),
            new Set([TokenKind.Caret]),
        );
    }

    private parseAmp(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parseComparison(),
            new Set([TokenKind.Amp]),
        );
    }

    private parseComparison(): Expression | undefined {
        let left = this.parseShift();
        while (left && this.atAny(
            TokenKind.Less,
            TokenKind.Greater,
            TokenKind.LessEqual,
            TokenKind.GreaterEqual,
            TokenKind.EqualEqual,
            TokenKind.NotEqual,
            TokenKind.KwIs,
            TokenKind.KwIn,
        )) {
            const op = this.advance();
            if (op.kind === TokenKind.KwIs) {
                if (this.match(TokenKind.KwNull)) {
                    left = this.mkAt<Expression>(startPosOf(left), {
                        kind: "is",
                        expression: left,
                        isNull: true,
                    });
                } else {
                    const type = this.parseType();
                    left = this.mkAt<Expression>(startPosOf(left), {
                        kind: "is",
                        expression: left,
                        type,
                        isNull: false,
                    });
                }
            } else {
                const right = this.parseShift();
                if (!right) break;
                left = this.mkAt<BinaryExpression>(startPosOf(left), {
                    kind: "binary",
                    operator: op.text,
                    left,
                    right,
                });
            }
        }
        return left;
    }

    private parseShift(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parseAdditive(),
            new Set([TokenKind.Shl, TokenKind.Shr]),
        );
    }

    private parseAdditive(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parseMultiplicative(),
            new Set([TokenKind.Plus, TokenKind.Sub]),
        );
    }

    private parseMultiplicative(): Expression | undefined {
        return this.parseBinaryLevel(
            () => this.parseUnary(),
            new Set([TokenKind.Mul, TokenKind.Div, TokenKind.Mod]),
        );
    }

    private parseBinaryLevel(
        next: () => Expression | undefined,
        operators: ReadonlySet<TokenKind>,
    ): Expression | undefined {
        let left = next();
        while (left && operators.has(this.current.kind)) {
            const op = this.advance();
            const right = next();
            if (!right) break;
            left = this.mkAt<BinaryExpression>(startPosOf(left), {
                kind: "binary",
                operator: op.text,
                left,
                right,
            });
        }
        return left;
    }

    private parseUnary(): Expression | undefined {
        if (!this.enterNesting()) return undefined;
        try {
            return this.parseUnaryInner();
        } finally {
            this.depth--;
        }
    }

    private parseUnaryInner(): Expression | undefined {
        if (this.atAny(TokenKind.Bang, TokenKind.Tilde, TokenKind.Sub, TokenKind.Plus)) {
            const startPos = this.pos;
            const op = this.advance();
            const operand = this.parseUnary();
            if (!operand) return undefined;
            return this.mk<UnaryExpression>(startPos, {
                kind: "unary",
                operator: op.text,
                operand,
            });
        }
        const primary = this.parsePrimary();
        if (!primary) return undefined;
        return this.parsePostfix(primary);
    }

    private parsePostfix(node: Expression): Expression {
        let result = node;
        for (;;) {
            if (this.at(TokenKind.Dot) && this.peek(1).kind === TokenKind.Identifier) {
                this.advance();
                const member = this.advance();
                result = this.mkAt<MemberAccess>(startPosOf(result), {
                    kind: "memberAccess",
                    object: result,
                    member: member.value,
                    memberToken: member,
                });
                continue;
            }
            if (this.at(TokenKind.Less)) {
                // Explicit generic call: `run<T>(x)`, `list.add<int>(x)`.
                const save = this.pos;
                const typeArgs = this.tryParseTypeArgs();
                if (typeArgs && this.at(TokenKind.LParen)) {
                    const args = this.parseArguments();
                    result = this.mkAt<CallExpression>(startPosOf(result), {
                        kind: "call",
                        callee: result,
                        args,
                        typeArgs,
                    });
                    continue;
                }
                this.pos = save;
            }
            if (this.at(TokenKind.LParen)) {
                const args = this.parseArguments();
                result = this.mkAt<CallExpression>(startPosOf(result), {
                    kind: "call",
                    callee: result,
                    args,
                    typeArgs: [],
                });
                continue;
            }
            if (this.at(TokenKind.LBracket)) {
                const startOffset = startPosOf(result);
                this.advance();
                if (this.at(TokenKind.Colon)) {
                    this.advance();
                    let endExpr: Expression | undefined;
                    if (!this.at(TokenKind.RBracket)) endExpr = this.parseExpression();
                    this.expect(TokenKind.RBracket, "Expected ']' after slice");
                    result = this.mkAt<SliceAccess>(startOffset, {
                        kind: "slice",
                        object: result,
                        endExpr,
                    });
                    continue;
                }
                const first = this.parseExpression();
                if (this.at(TokenKind.Colon)) {
                    this.advance();
                    let endExpr: Expression | undefined;
                    if (!this.at(TokenKind.RBracket)) endExpr = this.parseExpression();
                    this.expect(TokenKind.RBracket, "Expected ']' after slice");
                    result = this.mkAt<SliceAccess>(startOffset, {
                        kind: "slice",
                        object: result,
                        startExpr: first,
                        endExpr,
                    });
                    continue;
                }
                this.expect(TokenKind.RBracket, "Expected ']' after index");
                result = this.mkAt<IndexAccess>(startOffset, {
                    kind: "index",
                    object: result,
                    index: first ?? this.errorExpression(this.pos),
                });
                continue;
            }
            if (this.atAny(TokenKind.PlusPlus, TokenKind.SubSub)) {
                const op = this.advance();
                result = this.mkAt<PostfixExpression>(startPosOf(result), {
                    kind: "postfix",
                    operator: op.kind === TokenKind.PlusPlus ? "++" : "--",
                    operand: result,
                });
                continue;
            }
            break;
        }
        return result;
    }

    /** Attempts to parse `<T, U>` before a call; restores the position on failure. */
    private tryParseTypeArgs(): TypeRef[] | undefined {
        const save = this.pos;
        if (!this.at(TokenKind.Less)) return undefined;
        this.advance();
        const args: TypeRef[] = [];
        const first = this.parseType();
        if (!first) {
            this.pos = save;
            return undefined;
        }
        args.push(first);
        while (this.match(TokenKind.Comma)) {
            const next = this.parseType();
            if (!next) {
                this.pos = save;
                return undefined;
            }
            args.push(next);
        }
        if (this.at(TokenKind.Greater)) {
            this.advance();
            return args;
        }
        this.pos = save;
        return undefined;
    }

    private parseArguments(): Argument[] {
        const args: Argument[] = [];
        this.expect(TokenKind.LParen, "Expected '('");
        if (!this.at(TokenKind.RParen)) {
            do {
                const arg = this.parseArgument();
                if (arg) args.push(arg);
                else this.advance();
            } while (this.match(TokenKind.Comma));
        }
        this.expect(TokenKind.RParen, "Expected ')'");
        return args;
    }

    private parseArgument(): Argument | undefined {
        const startPos = this.pos;
        let isRef = false;
        if (this.at(TokenKind.KwRef) && this.peek(1).kind === TokenKind.Identifier) {
            isRef = true;
            this.advance();
        }
        // Named argument: `name = expr`.
        if (
            this.at(TokenKind.Identifier) &&
            this.peek(1).kind === TokenKind.Equal &&
            this.peek(2).kind !== TokenKind.Equal
        ) {
            const nameToken = this.advance();
            this.advance(); // =
            const value = this.parseExpression();
            if (!value) return undefined;
            return this.mk<Argument>(startPos, {
                kind: "argument",
                name: nameToken.value,
                nameToken,
                value,
                isRef,
            });
        }
        // Assignment-expression argument: `a = 1; b = 2; c`.
        if (this.looksLikeAssignExpr()) {
            const assignExpr = this.parseAssignExpr();
            if (assignExpr) {
                return this.mk<Argument>(startPos, {
                    kind: "argument",
                    value: assignExpr,
                    isRef,
                });
            }
        }
        const value = this.parseExpression();
        if (!value) return undefined;
        return this.mk<Argument>(startPos, { kind: "argument", value, isRef });
    }

    /** Assignment-expression form used by initializers and call arguments. */
    private looksLikeAssignExpr(): boolean {
        let i = this.pos;
        let depth = 0;
        for (; i < this.tokens.length; i++) {
            const kind = this.tokens[i].kind;
            if (kind === TokenKind.LParen || kind === TokenKind.LBracket || kind === TokenKind.LBrace) depth++;
            else if (kind === TokenKind.RParen || kind === TokenKind.RBracket || kind === TokenKind.RBrace) {
                if (depth === 0) return false;
                depth--;
            } else if (depth === 0) {
                if (ASSIGNMENT_OPS.has(kind)) {
                    // Require a `;` at depth 0 after the assignment.
                    for (let j = i + 1; j < this.tokens.length; j++) {
                        const inner = this.tokens[j].kind;
                        if (inner === TokenKind.Semicolon) return true;
                        if (inner === TokenKind.RParen || inner === TokenKind.Comma || inner === TokenKind.RBrace) {
                            return false;
                        }
                        if (inner === TokenKind.EndOfFile) return false;
                    }
                    return false;
                }
                if (kind === TokenKind.Semicolon || kind === TokenKind.Comma) return false;
            }
        }
        return false;
    }

    private parseAssignExpr(): AssignExprExpression | undefined {
        const startPos = this.pos;
        const assignments: AssignmentExpression[] = [];
        for (;;) {
            const assignStart = this.pos;
            const primary = this.parsePrimary();
            if (!primary) break;
            const target = this.parsePostfix(primary);
            if (!target) break;
            if (!this.atAny(...ASSIGNMENT_OPS)) break;
            const op = this.advance();
            const value = this.parseExpression();
            if (!value) break;
            assignments.push(
                this.mk<AssignmentExpression>(assignStart, {
                    kind: "assignment",
                    operator: op.text,
                    target,
                    value,
                }),
            );
            if (!this.match(TokenKind.Semicolon)) {
                this.error("Expected ';' after assignment in assignment expression");
                break;
            }
            if (!this.looksLikeAssignExpr()) break;
        }
        if (assignments.length === 0) return undefined;
        const result = this.parseExpression();
        if (!result) return undefined;
        return this.mk<AssignExprExpression>(startPos, {
            kind: "assignExpr",
            assignments,
            result,
        });
    }

    private parsePrimary(): Expression | undefined {
        const startPos = this.pos;
        const token = this.current;

        if (token.kind === TokenKind.Number) {
            this.advance();
            return this.mk<Literal>(startPos, {
                kind: "literal",
                literalKind: "number",
                value: token.text,
                token,
            });
        }
        if (token.kind === TokenKind.Float) {
            this.advance();
            return this.mk<Literal>(startPos, {
                kind: "literal",
                literalKind: "float",
                value: token.text,
                token,
            });
        }
        if (token.kind === TokenKind.String) {
            this.advance();
            return this.mk<Literal>(startPos, {
                kind: "literal",
                literalKind: "string",
                value: token.value,
                token,
            });
        }
        if (token.kind === TokenKind.InterpolatedString) {
            this.advance();
            return this.mk<Literal>(startPos, {
                kind: "literal",
                literalKind: "interp",
                value: token.text,
                token,
            });
        }
        if (token.kind === TokenKind.Char) {
            this.advance();
            return this.mk<Literal>(startPos, {
                kind: "literal",
                literalKind: "char",
                value: token.value,
                token,
            });
        }
        if (token.kind === TokenKind.KwTrue || token.kind === TokenKind.KwFalse) {
            this.advance();
            return this.mk<Literal>(startPos, {
                kind: "literal",
                literalKind: "bool",
                value: token.value,
                token,
            });
        }
        if (token.kind === TokenKind.KwNull) {
            this.advance();
            return this.mk<Literal>(startPos, {
                kind: "literal",
                literalKind: "null",
                value: "null",
                token,
            });
        }
        if (token.kind === TokenKind.KwAwait) {
            this.advance();
            const operand = this.parseUnary();
            return this.mk<UnaryExpression>(startPos, {
                kind: "unary",
                operator: "await",
                operand: operand ?? this.errorExpression(startPos),
            });
        }
        if (token.kind === TokenKind.KwDelete) {
            this.advance();
            const primary = this.parsePrimary();
            const operand = primary ? this.parsePostfix(primary) : this.errorExpression(startPos);
            return this.mk<UnaryExpression>(startPos, { kind: "unary", operator: "delete", operand });
        }
        if (token.kind === TokenKind.KwSelf) {
            this.advance();
            return this.mk<Expression>(startPos, { kind: "self", token });
        }
        if (token.kind === TokenKind.KwSuper) {
            this.advance();
            return this.mk<Expression>(startPos, { kind: "super", token });
        }
        if (token.kind === TokenKind.KwOther) {
            this.advance();
            return this.mk<Expression>(startPos, { kind: "other", token });
        }
        if (token.kind === TokenKind.Identifier) {
            // Lambda with explicit return type: `int(int x) => { ... }`.
            if (this.isLambdaAhead()) return this.parseLambda();
            this.advance();
            return this.mk<Expression>(startPos, {
                kind: "identifier",
                name: token.value,
                nameToken: token,
            });
        }
        if (token.kind === TokenKind.KwNew) {
            this.advance();
            // `new Foo(1, 2)`: the parenthesised part is the argument list.
            const type = this.parseType(false);
            if (!type) {
                this.error("Expected class name after 'new'");
                return undefined;
            }
            const args = this.at(TokenKind.LParen) ? this.parseArguments() : [];
            return this.mk<NewExpression>(startPos, { kind: "new", type, args });
        }
        if (token.kind === TokenKind.KwTypeof) {
            this.advance();
            this.expect(TokenKind.LParen, "Expected '(' after 'typeof'");
            const expression = this.parseExpression();
            this.expect(TokenKind.RParen, "Expected ')' after typeof operand");
            return this.mk<Expression>(startPos, {
                kind: "typeof",
                expression: expression ?? this.errorExpression(startPos),
            });
        }
        if (BUILTIN_TYPES.has(token.kind)) {
            if (this.isLambdaAhead()) return this.parseLambda();
            // Builtin casts are function-style: `int(x)`, `string(x)`.
            this.advance();
            const castType = this.mk<TypeRef>(startPos, {
                kind: "type",
                name: token.value,
                segments: [token.value],
                segmentTokens: [token],
                args: [],
                nullable: false,
                nameToken: token,
            });
            if (this.at(TokenKind.LParen)) {
                this.advance();
                const expression = this.parseExpression();
                if (this.match(TokenKind.Comma)) this.parseExpression();
                this.expect(TokenKind.RParen, "Expected ')' after cast operand");
                return this.mk<Expression>(startPos, {
                    kind: "cast",
                    type: castType,
                    expression: expression ?? this.errorExpression(startPos),
                });
            }
            return castType as unknown as Expression;
        }
        if (CONTAINER_TYPES.has(token.kind)) {
            if (this.isLambdaAhead()) return this.parseLambda();
            const type = this.parseType();
            if (!type) return undefined;
            if (this.at(TokenKind.LParen)) {
                const args = this.parseArguments();
                const expression = args.length > 0 ? args[0].value : this.errorExpression(startPos);
                return this.mk<Expression>(startPos, { kind: "cast", type, expression });
            }
            return type as unknown as Expression;
        }
        if (token.kind === TokenKind.LBracket) {
            this.advance();
            if (this.looksLikeComprehension()) return this.parseComprehension(startPos);
            const elements: Expression[] = [];
            if (!this.at(TokenKind.RBracket)) {
                do {
                    const element = this.parseExpression();
                    if (element) elements.push(element);
                    else break;
                } while (this.match(TokenKind.Comma));
            }
            this.expect(TokenKind.RBracket, "Expected ']' to close list literal");
            return this.mk<ListLiteral>(startPos, { kind: "list", elements });
        }
        if (token.kind === TokenKind.LBrace) {
            this.advance();
            const entries: DictEntry[] = [];
            if (!this.at(TokenKind.RBrace)) {
                do {
                    const entryStart = this.pos;
                    const key = this.parseExpression();
                    this.expect(TokenKind.Colon, "Expected ':' in dict literal");
                    const value = this.parseExpression();
                    if (key && value) {
                        entries.push(
                            this.mk<DictEntry>(entryStart, { kind: "dictEntry", key, value }),
                        );
                    }
                } while (this.match(TokenKind.Comma));
            }
            this.expect(TokenKind.RBrace, "Expected '}' to close dict literal");
            return this.mk<DictLiteral>(startPos, { kind: "dict", entries });
        }
        if (token.kind === TokenKind.LParen) {
            return this.parseParenthesizedOrCast();
        }

        // Anything else cannot start an expression: report once and stop.
        this.error(`Expected an expression but found ${describe(token)}`);
        return undefined;
    }

    /** True when the bracket just past `[` contains a top-level `;`. */
    private looksLikeComprehension(): boolean {
        let depth = 0;
        for (let index = this.pos; index < this.tokens.length; index++) {
            const kind = this.tokens[index].kind;
            if (kind === TokenKind.LParen || kind === TokenKind.LBracket || kind === TokenKind.LBrace) {
                depth++;
            } else if (kind === TokenKind.RParen || kind === TokenKind.RBracket || kind === TokenKind.RBrace) {
                if (depth === 0) return false;
                depth--;
            } else if (kind === TokenKind.Semicolon && depth === 0) {
                return true;
            } else if (kind === TokenKind.EndOfFile) {
                return false;
            }
        }
        return false;
    }

    /**
     * `[result; int x in range(10), int y = f(x) ; when cond ; while cond]`.
     * 2.4.0 adds the typed assignment clause (`int y = f(x)`).
     */
    private parseComprehension(startPos: number): ListComprehension {
        const result = this.parseExpression() ?? this.errorExpression(startPos);
        this.expect(TokenKind.Semicolon, "Expected ';' after the comprehension expression");
        const clauses: ComprehensionClause[] = [];
        if (this.match(TokenKind.LParen)) {
            // `(int x, y; x in A, y in B)` — declarations sharing one type.
            const declared: { name: string; type: TypeRef }[] = [];
            let lastType: TypeRef | undefined;
            while (!this.at(TokenKind.Semicolon) && !this.at(TokenKind.RParen) && !this.at(TokenKind.EndOfFile)) {
                const shared =
                    lastType !== undefined &&
                    this.at(TokenKind.Identifier) &&
                    (this.peek(1).kind === TokenKind.Comma || this.peek(1).kind === TokenKind.Semicolon);
                const type = shared ? lastType : this.parseType();
                if (!type) {
                    this.error("Expected a type in the list comprehension");
                    break;
                }
                if (!this.at(TokenKind.Identifier)) {
                    this.error("Expected a variable name in the list comprehension");
                    break;
                }
                const nameToken = this.advance();
                declared.push({ name: nameToken.value, type });
                lastType = type;
                if (!this.match(TokenKind.Comma)) break;
            }
            this.expect(TokenKind.Semicolon, "Expected ';' after the comprehension variables");
            do {
                this.parseComprehensionClause(
                    clauses,
                    (name) => declared.find((entry) => entry.name === name)?.type,
                );
                if (!this.match(TokenKind.Comma)) break;
            } while (!this.at(TokenKind.RParen) && !this.at(TokenKind.EndOfFile));
            this.expect(TokenKind.RParen, "Expected ')' after the comprehension variables");
        } else {
            do {
                this.parseComprehensionClause(clauses, () => undefined);
                if (!this.match(TokenKind.Comma)) break;
            } while (!this.at(TokenKind.EndOfFile));
        }

        let condition: Expression | undefined;
        let whileCondition: Expression | undefined;
        this.match(TokenKind.Semicolon);
        if (this.at(TokenKind.Identifier) && this.current.value === "when") {
            this.advance();
            condition = this.parseExpression();
            this.match(TokenKind.Semicolon);
        }
        if (this.at(TokenKind.KwWhile)) {
            this.advance();
            whileCondition = this.parseExpression();
            this.match(TokenKind.Semicolon);
        }
        this.expect(TokenKind.RBracket, "Expected ']' to close the list comprehension");
        return this.mk<ListComprehension>(startPos, {
            kind: "comprehension",
            result,
            clauses,
            condition,
            whileCondition,
        });
    }

    private parseComprehensionClause(
        clauses: ComprehensionClause[],
        typeFor: (name: string) => TypeRef | undefined,
    ): void {
        const clauseStart = this.pos;
        let type: TypeRef | undefined;
        if (
            this.at(TokenKind.Identifier) &&
            (this.peek(1).kind === TokenKind.KwIn || this.peek(1).kind === TokenKind.Equal)
        ) {
            // Shared-type shorthand: `(int x, y; x in A, y in B)`.
            type = typeFor(this.current.value);
        } else {
            type = this.parseType();
        }
        if (!type) {
            this.error("Expected a type in the list comprehension");
            return;
        }
        if (!this.at(TokenKind.Identifier)) {
            this.error("Expected a variable name in the list comprehension");
            return;
        }
        const nameToken = this.advance();
        if (this.match(TokenKind.KwIn)) {
            const iterable = this.parseExpression();
            clauses.push(
                this.mk<ComprehensionClause>(clauseStart, {
                    kind: "comprehensionClause",
                    type,
                    name: nameToken.value,
                    nameToken,
                    iterable,
                    isAssignment: false,
                }),
            );
        } else if (this.match(TokenKind.Equal)) {
            const value = this.parseExpression();
            clauses.push(
                this.mk<ComprehensionClause>(clauseStart, {
                    kind: "comprehensionClause",
                    type: type ?? typeFor(nameToken.value),
                    name: nameToken.value,
                    nameToken,
                    value,
                    isAssignment: true,
                }),
            );
        } else {
            this.error("Expected 'in' or '=' in the list comprehension");
        }
    }

    private parseParenthesizedOrCast(): Expression | undefined {
        const startPos = this.pos;
        const close = this.matchingParen(this.pos);

        // `( ... ) => ...` lambda.
        if (close > 0 && this.tokens[close + 1]?.kind === TokenKind.Arrow) {
            return this.parseLambda();
        }

        // Cast: `(Type)expr`.
        const cast = this.tryParseCast(startPos);
        if (cast) return cast;

        this.advance(); // (

        // Assignment-expression: `(a = 1; a)`.
        if (this.looksLikeAssignExpr()) {
            const assignExpr = this.parseAssignExpr();
            if (assignExpr) {
                this.expect(TokenKind.RParen, "Expected ')'");
                return assignExpr;
            }
        }

        const first = this.parseExpression();
        if (this.match(TokenKind.Comma)) {
            // Tuple / array literal; a trailing comma is allowed: `(42, )`.
            const elements: Expression[] = [];
            if (first) elements.push(first);
            while (!this.at(TokenKind.RParen) && !this.at(TokenKind.EndOfFile)) {
                const element = this.parseExpression();
                if (element) elements.push(element);
                else break;
                if (!this.match(TokenKind.Comma)) break;
            }
            this.expect(TokenKind.RParen, "Expected ')' after tuple literal");
            return this.mk<ListLiteral>(startPos, { kind: "list", elements });
        }
        this.expect(TokenKind.RParen, "Expected ')'");
        return first;
    }

    private tryParseCast(startPos: number): Expression | undefined {
        const close = this.matchingParen(startPos);
        if (close < 0) return undefined;
        const inner = this.tokens.slice(startPos + 1, close);
        if (inner.length === 0) return undefined;

        // A cast needs a type that cannot be a plain expression.
        const first = inner[0];
        const isType =
            BUILTIN_TYPES.has(first.kind) ||
            CONTAINER_TYPES.has(first.kind) ||
            (first.kind === TokenKind.Identifier && this.knownTypes.has(first.value));
        if (!isType) return undefined;

        const after = this.tokens[close + 1];
        if (!after) return undefined;
        if (!this.canStartExpression(after)) return undefined;

        this.advance(); // (
        const type = this.parseType();
        if (!type) return undefined;
        if (!this.expect(TokenKind.RParen, "Expected ')' after cast type")) return undefined;
        const expression = this.parsePostfix(this.parsePrimary() as Expression);
        if (!expression) return undefined;
        return this.mk<Expression>(startPos, { kind: "cast", type, expression });
    }

    private canStartExpression(token: Token): boolean {
        if (STATEMENT_KEYWORDS.has(token.kind)) return false;
        if (
            token.kind === TokenKind.Identifier ||
            token.kind === TokenKind.Number ||
            token.kind === TokenKind.Float ||
            token.kind === TokenKind.String ||
            token.kind === TokenKind.Char ||
            token.kind === TokenKind.InterpolatedString ||
            token.kind === TokenKind.KwSelf ||
            token.kind === TokenKind.KwSuper ||
            token.kind === TokenKind.KwOther ||
            token.kind === TokenKind.KwNew ||
            token.kind === TokenKind.KwTrue ||
            token.kind === TokenKind.KwFalse ||
            token.kind === TokenKind.KwNull ||
            token.kind === TokenKind.LBracket ||
            token.kind === TokenKind.LBrace ||
            token.kind === TokenKind.LParen ||
            token.kind === TokenKind.KwTypeof
        ) {
            return true;
        }
        return false;
    }

    private isLambdaAhead(): boolean {
        const afterType = this.skipTypeTokens(this.pos);
        if (afterType < 0) return false;
        if (this.tokens[afterType]?.kind !== TokenKind.LParen) return false;
        const close = this.matchingParen(afterType);
        if (close < 0) return false;
        return this.tokens[close + 1]?.kind === TokenKind.Arrow;
    }

    private parseLambda(): LambdaExpression {
        const startPos = this.pos;
        let returnType: TypeRef | undefined;
        if (!this.at(TokenKind.LParen)) {
            returnType = this.parseType();
        }
        const params = this.parseParamList();
        void returnType;
        this.expect(TokenKind.Arrow, "Expected '=>' in lambda");
        const byRef = this.match(TokenKind.KwRef);
        let body: Block | Expression;
        if (this.at(TokenKind.LBrace)) {
            body = this.parseBlock();
        } else {
            const expression = this.parseExpression();
            body = expression ?? this.errorExpression(startPos);
        }
        return this.mk<LambdaExpression>(startPos, {
            kind: "lambda",
            params,
            body,
            byRef,
        });
    }

    private errorExpression(startPos: number): Expression {
        return this.mk<Expression>(startPos, { kind: "errorExpression" });
    }

    private emptyBlock(): Block {
        return this.mk<Block>(this.pos, { kind: "block", statements: [] });
    }
}

function startPosOf(node: AstNode): number {
    return node.start;
}

function isDeclaration(node: AstNode): boolean {
    return (
        node.kind === "class" ||
        node.kind === "enum" ||
        node.kind === "function" ||
        node.kind === "variable" ||
        node.kind === "namespace" ||
        node.kind === "extern" ||
        node.kind === "signal"
    );
}

function tokenText(kind: TokenKind): string {
    return kind;
}

/**
 * Tokens that may follow a function type's parameter list. Deliberately
 * excludes `(`: `(Foo)(x)` is a cast, not the type `Foo(x)`.
 */
function isFunctionTypeFollower(kind: TokenKind): boolean {
    switch (kind) {
        case TokenKind.Identifier:
        case TokenKind.Question:
        case TokenKind.Greater:
        case TokenKind.Shr:
        case TokenKind.Comma:
        case TokenKind.RParen:
        case TokenKind.RBracket:
        case TokenKind.Semicolon:
        case TokenKind.Equal:
        case TokenKind.ArrowRight:
        case TokenKind.Colon:
        case TokenKind.LBracket:
        case TokenKind.KwReturn:
        case TokenKind.KwConst:
        case TokenKind.EndOfFile:
            return true;
        default:
            return false;
    }
}

function describe(token: Token): string {
    switch (token.kind) {
        case TokenKind.EndOfFile:
            return "end of file";
        case TokenKind.Identifier:
            return `identifier '${token.value}'`;
        case TokenKind.Number:
        case TokenKind.Float:
            return `number '${token.text}'`;
        case TokenKind.String:
            return "string literal";
        case TokenKind.Char:
            return "char literal";
        case TokenKind.InterpolatedString:
            return "interpolated string";
        case TokenKind.Error:
            return `invalid character '${token.text}'`;
        default:
            return `'${token.text || token.kind}'`;
    }
}

export { startPosOf };
