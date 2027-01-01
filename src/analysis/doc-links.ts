import { BuiltinContainer, BuiltinMethod, builtinContainerName, builtinMethodFor } from "./builtin-members";
import { ResolverContext, ResolvedSymbol, findClass, membersOfClass, resolveName } from "./resolve";
import { ClassInfo, DeclInfo, FileDeclarations } from "../index/declarations";
import { ModuleInfo } from "../index/project";
import { BUILTIN_TYPE_KEYWORDS, CommentToken, Token, TokenKind } from "../lexer/token";
import { lex } from "../lexer/lexer";

export interface DocLinkTarget {
    symbol?: ResolvedSymbol;
    builtinType?: string;
    builtinMethod?: { container: BuiltinContainer; method: BuiltinMethod };
}

export interface DocLinkStep {
    start: number;
    end: number;
    target: DocLinkTarget;
}

export interface DocLinkResolution {
    target: DocLinkTarget;
    steps: DocLinkStep[];
}

/**
 * Resolves the symbol named by a `[`name`]` documentation link.
 *
 * Only the link text is resolved; the comment is never parsed or type-checked
 * as code. Dotted Vox-style paths (`Heap.push`, `self._inner`, `math.sqrt`)
 * and built-in types/methods (`List`, `List.add`) are supported.
 */
export function resolveDocLink(
    ctx: ResolverContext,
    comment: CommentToken,
    start: number,
    end: number,
): DocLinkResolution | undefined {
    const content = ctx.file.text.slice(start, end);
    const tokens = lex(content).tokens;
    const first = tokens[0];
    if (!first || !isChainStart(first)) return undefined;

    const chain: Token[] = [first];
    let index = 1;
    while (
        tokens[index]?.kind === TokenKind.Dot &&
        isChainName(tokens[index + 1])
    ) {
        chain.push(tokens[index + 1]);
        index += 2;
    }

    index = skipReferenceSuffix(tokens, index);
    if (tokens[index] && tokens[index].kind !== TokenKind.EndOfFile) return undefined;

    const ownerClass = classOwningComment(ctx, comment);
    let target = resolveStart(ctx, comment, ownerClass, first);
    if (!target) return undefined;

    const steps: DocLinkStep[] = [
        { start: start + first.start, end: start + first.end, target },
    ];
    for (const token of chain.slice(1)) {
        target = stepTarget(ctx, target, token.value);
        if (!target) return undefined;
        steps.push({ start: start + token.start, end: start + token.end, target });
    }
    return { target, steps };
}

function isChainStart(token: Token | undefined): boolean {
    if (!token) return false;
    return (
        token.kind === TokenKind.Identifier ||
        token.kind === TokenKind.KwSelf ||
        token.kind === TokenKind.KwSuper ||
        token.kind === TokenKind.KwOther ||
        token.kind === TokenKind.KwTuple ||
        BUILTIN_TYPE_KEYWORDS.has(token.kind)
    );
}

function isChainName(token: Token | undefined): token is Token {
    return token?.kind === TokenKind.Identifier;
}

/** Allows `T`, `T?`, `Heap<T>`, `push()` and combinations of those suffixes. */
function skipReferenceSuffix(tokens: Token[], index: number): number {
    if (tokens[index]?.kind === TokenKind.Less) {
        index = skipBalanced(tokens, index, TokenKind.Less, TokenKind.Greater);
    }
    if (tokens[index]?.kind === TokenKind.LParen) {
        index = skipBalanced(tokens, index, TokenKind.LParen, TokenKind.RParen);
    }
    while (tokens[index]?.kind === TokenKind.Question) index++;
    return index;
}

function skipBalanced(tokens: Token[], index: number, open: TokenKind, close: TokenKind): number {
    let depth = 1;
    let cursor = index + 1;
    while (cursor < tokens.length && tokens[cursor].kind !== TokenKind.EndOfFile) {
        const kind = tokens[cursor].kind;
        if (kind === open) depth++;
        else if (kind === close) depth--;
        else if (open === TokenKind.Less && kind === TokenKind.Shr) depth -= 2;
        if (depth <= 0) return cursor + 1;
        cursor++;
    }
    return cursor;
}

/** A class-level doc sits just before its declaration; a member doc is inside it. */
function classOwningComment(ctx: ResolverContext, comment: CommentToken): ClassInfo | undefined {
    let inside: ClassInfo | undefined;
    for (const info of ctx.file.classes.values()) {
        if (info.decl.start <= comment.start && comment.end <= info.decl.end) {
            if (!inside || info.decl.end - info.decl.start < inside.decl.end - inside.decl.start) {
                inside = info;
            }
        }
    }
    if (inside) return inside;

    const doc = comment.body.trim();
    let following: ClassInfo | undefined;
    for (const info of ctx.file.classes.values()) {
        if (info.decl.doc !== doc || info.decl.start <= comment.end) continue;
        if (!following || info.decl.start < following.decl.start) following = info;
    }
    return following;
}

function resolveStart(
    ctx: ResolverContext,
    comment: CommentToken,
    ownerClass: ClassInfo | undefined,
    token: Token,
): DocLinkTarget | undefined {
    if (token.kind === TokenKind.KwSelf || token.kind === TokenKind.KwOther) {
        return ownerClass
            ? { symbol: { kind: "type", classInfo: ownerClass, decl: ownerClass.decl } }
            : undefined;
    }
    if (token.kind === TokenKind.KwSuper) {
        const base = ownerClass?.bases[0];
        const info = base ? findClass(ctx, base) : undefined;
        return info ? { symbol: { kind: "type", classInfo: info, decl: info.decl } } : undefined;
    }
    if (BUILTIN_TYPE_KEYWORDS.has(token.kind) || token.kind === TokenKind.KwTuple) {
        return { builtinType: token.value };
    }
    if (token.kind !== TokenKind.Identifier) return undefined;

    if (ownerClass) {
        const members = membersOfClass(ctx, ownerClass, token.value);
        if (members.length > 0) return { symbol: { kind: "decl", decl: members[0] } };
    }
    const resolved = resolveName(ctx, token.value, comment.start, undefined);
    if (resolved) return { symbol: resolved };
    const classInfo = findClass(ctx, token.value);
    return classInfo
        ? { symbol: { kind: "type", classInfo, decl: classInfo.decl } }
        : undefined;
}

function stepTarget(ctx: ResolverContext, target: DocLinkTarget, name: string): DocLinkTarget | undefined {
    if (target.builtinType) {
        const container = builtinContainerName(target.builtinType);
        const method = container ? builtinMethodFor(target.builtinType, name) : undefined;
        return container && method ? { builtinMethod: { container, method } } : undefined;
    }
    if (target.builtinMethod || !target.symbol) return undefined;

    const symbol = target.symbol;
    if (symbol.kind === "module" && symbol.module) {
        return resolveModuleMember(symbol.module, name);
    }
    if (symbol.kind === "type" && symbol.classInfo) {
        return resolveClassMember(ctx, symbol.classInfo, name);
    }
    if (symbol.kind === "decl" && symbol.decl) {
        const decl = symbol.decl;
        if (decl.kind === "class" || decl.kind === "struct" || decl.kind === "interface") {
            const classInfo = findClass(ctx, decl.name);
            return classInfo ? resolveClassMember(ctx, classInfo, name) : undefined;
        }
        const typeName = decl.typeName ?? decl.returnType;
        if (!typeName) return undefined;
        const container = builtinContainerName(typeName);
        if (container) {
            const method = builtinMethodFor(typeName, name);
            return method ? { builtinMethod: { container, method } } : undefined;
        }
        const classInfo = findClass(ctx, baseType(typeName));
        return classInfo ? resolveClassMember(ctx, classInfo, name) : undefined;
    }
    return undefined;
}

function resolveModuleMember(module: ModuleInfo, name: string): DocLinkTarget | undefined {
    const file: FileDeclarations | undefined = module.file;
    if (!file) return undefined;
    const classInfo = file.classes.get(name);
    if (classInfo) return { symbol: { kind: "type", classInfo, decl: classInfo.decl } };
    const enumInfo = file.enums.get(name);
    if (enumInfo) return { symbol: { kind: "type", decl: enumInfo.decl } };
    const declarations: DeclInfo[] | undefined = file.topLevel.get(name);
    return declarations && declarations.length > 0
        ? { symbol: { kind: "decl", decl: declarations[0] } }
        : undefined;
}

function resolveClassMember(ctx: ResolverContext, classInfo: ClassInfo, name: string): DocLinkTarget | undefined {
    const members = membersOfClass(ctx, classInfo, name);
    return members.length > 0 ? { symbol: { kind: "decl", decl: members[0] } } : undefined;
}

function baseType(typeName: string): string {
    const cleaned = typeName.replace(/\?+$/, "").trim();
    const open = cleaned.indexOf("<");
    return open > 0 ? cleaned.slice(0, open).trim() : cleaned;
}
