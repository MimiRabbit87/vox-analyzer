import { Token, TokenKind } from "../lexer/token";
import { AstNode, Expression, TypeRef, VariableDecl, nodeAtOffset } from "../parser/ast";
import { LineIndex } from "../lexer/line-index";
import { URI } from "vscode-uri";
import {
    ClassInfo,
    DeclInfo,
    EnumInfo,
    FileDeclarations,
    ParamInfo,
    typeRefToString,
} from "../index/declarations";
import { ImportInfo, ModuleInfo, ProjectIndex } from "../index/project";
import { builtinMethodFor, builtinMethodReturnType } from "./builtin-members";

export interface ResolverContext {
    project: ProjectIndex;
    file: FileDeclarations;
    imports: ImportInfo;
    /** Per-context memo for append-class lookups. */
    classCache?: {
        host: Map<string, ClassInfo | undefined>;
        appended: Map<string, DeclInfo[]>;
    };
}

export interface TypeInfo {
    /** Rendered type when it is not a user class (int, string, List<int>, ...). */
    typeName?: string;
    classInfo?: ClassInfo;
    module?: ModuleInfo;
}

export interface ResolvedSymbol {
    kind: "decl" | "module" | "type";
    decl?: DeclInfo;
    module?: ModuleInfo;
    classInfo?: ClassInfo;
}

export function resolverFor(project: ProjectIndex, file: FileDeclarations): ResolverContext {
    return { project, file, imports: project.importsFor(file) };
}

/** Module alias from `using`, or the enclosing package (see `moduleAliasFallback`). */
export function moduleAlias(ctx: ResolverContext, alias: string): ModuleInfo | undefined {
    return ctx.imports.aliasModules.get(alias) ?? ctx.project.moduleAliasFallback(ctx.file, alias);
}

// ---------------------------------------------------------------------------
// Highlighting / token lookup
// ---------------------------------------------------------------------------

export function tokenAt(file: FileDeclarations, offset: number): Token | undefined {
    const tokens = file.tokens;
    // Last token starting at or before the offset.
    let lo = 0;
    let hi = tokens.length - 1;
    let index = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (tokens[mid].start <= offset) {
            index = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (index < 0) return undefined;
    const token = tokens[index];
    if (offset > token.end) return undefined;
    // At a word/punctuation boundary editors usually mean the word on the left
    // (`foo|(`), so prefer an identifier that ends exactly at the offset.
    if (
        token.start === offset &&
        index > 0 &&
        tokens[index - 1].end === offset &&
        isWordToken(tokens[index - 1]) &&
        !isWordToken(token)
    ) {
        return tokens[index - 1];
    }
    return token;
}

function isWordToken(token: Token): boolean {
    return (
        token.kind === TokenKind.Identifier ||
        token.kind === TokenKind.KwSelf ||
        token.kind === TokenKind.KwSuper ||
        token.kind === TokenKind.KwOther
    );
}

/** Tokens of a `a.b.c` chain ending exactly at `endOffset` (a dot's position). */
export function chainBefore(file: FileDeclarations, endOffset: number): Token[] {
    const tokens = file.tokens;
    const result: Token[] = [];
    let index = -1;
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].end <= endOffset) index = i;
        else break;
    }
    while (index >= 0) {
        const token = tokens[index];
        if (token.kind === TokenKind.Identifier || token.kind === TokenKind.KwSelf) {
            result.unshift(token);
            if (tokens[index - 1]?.kind === TokenKind.Dot) {
                index -= 2;
                continue;
            }
            break;
        }
        if (token.kind === TokenKind.Dot) {
            index--;
            continue;
        }
        break;
    }
    return result;
}

// ---------------------------------------------------------------------------
// Name resolution
// ---------------------------------------------------------------------------

export function enclosingClass(file: FileDeclarations, node: AstNode | undefined): ClassInfo | undefined {
    let current = node;
    while (current) {
        if (current.kind === "class") {
            return file.classes.get(current.name);
        }
        current = current.parent;
    }
    return undefined;
}

/** Builds a synthetic declaration for a local variable, parameter or loop variable. */
function localDecl(
    file: FileDeclarations,
    kind: "variable" | "param",
    name: string,
    typeName: string,
    start?: number,
    end?: number,
    isConst = false,
): DeclInfo {
    return {
        kind,
        name,
        uri: file.uri,
        filePath: file.path,
        nameStart: start ?? 0,
        nameEnd: end ?? 0,
        start: start ?? 0,
        end: end ?? 0,
        detail: `${typeName} ${name}`,
        typeName,
        isConst,
    };
}

/** Local variables and parameters visible at `offset`, innermost last. */
export function localsInScope(file: FileDeclarations, startNode: AstNode | undefined, offset: number): DeclInfo[] {
    const result: DeclInfo[] = [];
    let node = startNode;
    while (node) {
        if (node.kind === "function" || node.kind === "constructor") {
            for (const param of node.params) {
                const typeName = typeRefToString(param.type);
                result.push(
                    localDecl(
                        file,
                        "param",
                        param.name,
                        // A `*T rest` parameter is a List<T> inside the body.
                        param.isRest ? `List<${typeName}>` : typeName,
                        param.nameToken.start,
                        param.nameToken.end,
                    ),
                );
            }
        } else if (node.kind === "lambda") {
            for (const param of node.params) {
                const typeName = typeRefToString(param.type);
                result.push(
                    localDecl(
                        file,
                        "param",
                        param.name,
                        param.isRest ? `List<${typeName}>` : typeName,
                        param.nameToken.start,
                        param.nameToken.end,
                    ),
                );
            }
        } else if (node.kind === "block" || node.kind === "program") {
            const statements =
                node.kind === "block" ? node.statements : node.body;
            for (const statement of statements) {
                if (statement.start > offset) break;
                collectLocalsFromStatement(file, statement, result);
            }
        } else if (node.kind === "for" && node.initializer) {
            collectLocalsFromStatement(file, node.initializer, result);
        } else if (node.kind === "foreach") {
            for (const variable of node.variables) {
                result.push(
                    localDecl(
                        file,
                        "variable",
                        variable.name,
                        typeRefToString(variable.type),
                        variable.nameToken.start,
                        variable.nameToken.end,
                    ),
                );
            }
        } else if (node.kind === "catch") {
            if (node.name) {
                result.push(
                    localDecl(
                        file,
                        "variable",
                        node.name,
                        typeRefToString(node.type),
                        node.nameToken?.start,
                        node.nameToken?.end,
                    ),
                );
            }
        } else if (node.kind === "comprehension") {
            // Comprehension variables are bound per iteration (2.0.0 / 2.4.0) and
            // are visible in the result expression, the filters and every clause.
            for (const clause of node.clauses) {
                if (!clause.type) continue;
                result.push(
                    localDecl(
                        file,
                        "variable",
                        clause.name,
                        typeRefToString(clause.type),
                        clause.nameToken.start,
                        clause.nameToken.end,
                    ),
                );
            }
        }
        node = node.parent;
    }
    return result;
}

function collectLocalsFromStatement(
    file: FileDeclarations,
    statement: AstNode,
    result: DeclInfo[],
): void {
    if (statement.kind === "variable") {
        const variable = statement as VariableDecl;
        for (const declarator of variable.declarators) {
            result.push(
                localDecl(
                    file,
                    "variable",
                    declarator.name,
                    typeRefToString(variable.type),
                    declarator.nameToken.start,
                    declarator.nameToken.end,
                    variable.isConst,
                ),
            );
        }
    } else if (statement.kind === "nestedFunction") {
        const declaration = statement.declaration;
        result.push(
            localDecl(
                file,
                "variable",
                declaration.name,
                declaration.returnType ? typeRefToString(declaration.returnType) : "function",
                declaration.nameToken.start,
                declaration.nameToken.end,
            ),
        );
    }
}

function importsProvide(ctx: ResolverContext, name: string): DeclInfo | ResolvedSymbol | undefined {
    for (const module of ctx.imports.flatModules) {
        if (!module.file) continue;
        const declarations = module.file.topLevel.get(name);
        if (declarations && declarations.length > 0) return { kind: "decl", decl: declarations[0] };
    }
    return undefined;
}

function findClassInContext(ctx: ResolverContext, name: string): ClassInfo | undefined {
    const local = ctx.file.classes.get(name);
    if (local) return local;
    for (const module of ctx.imports.flatModules) {
        const found = module.file?.classes.get(name);
        if (found) return found;
    }
    return undefined;
}

function findEnumInContext(ctx: ResolverContext, name: string): EnumInfo | undefined {
    const local = ctx.file.enums.get(name);
    if (local) return local;
    for (const module of ctx.imports.flatModules) {
        const found = module.file?.enums.get(name);
        if (found) return found;
    }
    return undefined;
}

export function findClass(
    ctx: ResolverContext,
    name: string,
    seen = new Set<string>(),
): ClassInfo | undefined {
    if (!name) return undefined;
    if (seen.has(name)) return undefined;
    seen.add(name);

    if (name.includes(".")) {
        const [alias, ...rest] = name.split(".");
        const module = moduleAlias(ctx, alias);
        if (module?.file) {
            const target = rest.join(".");
            const direct = module.file.classes.get(target);
            if (direct) return direct;
        }
    }

    const direct = findClassInContext(ctx, name);
    if (direct) return direct;
    for (const module of ctx.imports.flatModules) {
        const found = module.file?.classes.get(name);
        if (found) return found;
    }
    return undefined;
}

/** True when `className` is `baseName` or derives from it, transitively. */
export function isDerivedFrom(
    ctx: ResolverContext,
    className: string,
    baseName: string,
    seen = new Set<string>(),
): boolean {
    if (className === baseName) return true;
    if (seen.has(className)) return false;
    seen.add(className);
    const classInfo = findClass(ctx, className);
    if (!classInfo) return false;
    for (const base of classInfo.bases) {
        if (isDerivedFrom(ctx, base, baseName, seen)) return true;
    }
    return false;
}

/** All members of a class including inherited ones. */
export function membersOfClass(
    ctx: ResolverContext,
    classInfo: ClassInfo,
    name: string,
    seen = new Set<string>(),
): DeclInfo[] {
    if (seen.has(classInfo.name)) return [];
    seen.add(classInfo.name);
    const direct = classInfo.members.get(name);
    if (direct && direct.length > 0) return direct;
    // An `Append class` block only sees its host through `other`, so members
    // that live on the host still have to resolve here.
    if (classInfo.isAppend) {
        const host = hostClass(ctx, classInfo.name);
        if (host) {
            // A fresh `seen` set: the host has the same class name as the block.
            const fromHost = membersOfClass(ctx, host, name, new Set<string>());
            if (fromHost.length > 0) return fromHost;
        }
    }
    const appended = appendedMembers(ctx, classInfo.name).filter((member) => member.name === name);
    if (appended.length > 0) return appended;
    for (const base of classInfo.bases) {
        // A fresh `seen` for findClass: the shared one tracks classes we have
        // already searched for the member, and findClass would add the base to
        // it before membersOfClass could look at the base's own members.
        const baseClass = findClass(ctx, base);
        if (baseClass) {
            const inherited = membersOfClass(ctx, baseClass, name, seen);
            if (inherited.length > 0) return inherited;
        }
    }
    return [];
}

export function allMembers(
    ctx: ResolverContext,
    classInfo: ClassInfo,
    seen = new Set<string>(),
): DeclInfo[] {
    if (seen.has(classInfo.name)) return [];
    seen.add(classInfo.name);
    const result: DeclInfo[] = [];
    for (const members of classInfo.members.values()) result.push(...members);
    if (classInfo.isAppend) {
        const host = hostClass(ctx, classInfo.name);
        // A fresh `seen` set: the host has the same class name as the block.
        if (host) result.push(...allMembers(ctx, host, new Set<string>()));
    }
    result.push(...appendedMembers(ctx, classInfo.name));
    for (const base of classInfo.bases) {
        const baseClass = findClass(ctx, base);
        if (baseClass) result.push(...allMembers(ctx, baseClass, seen));
    }
    return result;
}

/** Files whose classes can extend the one being resolved. */
function classFiles(ctx: ResolverContext): (FileDeclarations | undefined)[] {
    const files: (FileDeclarations | undefined)[] = [ctx.file];
    for (const module of ctx.imports.flatModules) files.push(module.file);
    for (const module of ctx.imports.aliasModules.values()) files.push(module.file);
    return files;
}

/** The real (non-append) declaration of a class, when one is visible. */
export function hostClass(ctx: ResolverContext, name: string): ClassInfo | undefined {
    const cache = (ctx.classCache ??= { host: new Map(), appended: new Map() });
    if (cache.host.has(name)) return cache.host.get(name);
    let result: ClassInfo | undefined;
    for (const file of classFiles(ctx)) {
        const info = file?.classes.get(name);
        if (info && !info.isAppend) {
            result = info;
            break;
        }
    }
    cache.host.set(name, result);
    return result;
}

/** Members added to `name` by `Append class` blocks in visible files. */
function appendedMembers(ctx: ResolverContext, name: string): DeclInfo[] {
    const cache = (ctx.classCache ??= { host: new Map(), appended: new Map() });
    const cached = cache.appended.get(name);
    if (cached) return cached;
    const result: DeclInfo[] = [];
    const seen = new Set<ClassInfo>();
    for (const file of classFiles(ctx)) {
        const info = file?.classes.get(name);
        if (!info || !info.isAppend || seen.has(info)) continue;
        seen.add(info);
        for (const members of info.members.values()) result.push(...members);
    }
    cache.appended.set(name, result);
    return result;
}

/** Resolves a bare identifier visible at `offset`. */
export function resolveName(
    ctx: ResolverContext,
    name: string,
    offset: number,
    startNode: AstNode | undefined,
): ResolvedSymbol | undefined {
    // 1. locals / parameters
    const locals = localsInScope(ctx.file, startNode, offset);
    for (let i = locals.length - 1; i >= 0; i--) {
        if (locals[i].name === name) return { kind: "decl", decl: locals[i] };
    }

    // 2. enclosing class members
    const classInfo = enclosingClass(ctx.file, startNode);
    if (classInfo) {
        const members = membersOfClass(ctx, classInfo, name);
        if (members.length > 0) return { kind: "decl", decl: members[0] };
        const nested = ctx.file.classes.get(name);
        if (nested) return { kind: "type", classInfo: nested, decl: nested.decl };
    }

    // 3. this file's top level
    const local = ctx.file.topLevel.get(name);
    if (local && local.length > 0) return { kind: "decl", decl: local[0] };
    const localEnum = ctx.file.enums.get(name);
    if (localEnum) return { kind: "type", decl: localEnum.decl };

    // 4. flat imports
    const imported = importsProvide(ctx, name);
    if (imported) return imported as ResolvedSymbol;

    // 5. module aliases
    const module = moduleAlias(ctx, name);
    if (module) return { kind: "module", module };

    const enumInfo = findEnumInContext(ctx, name);
    if (enumInfo) return { kind: "type", decl: enumInfo.decl };

    return undefined;
}

// ---------------------------------------------------------------------------
// Type inference
// ---------------------------------------------------------------------------

const PRIMITIVES = new Set([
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

function typeInfoForName(ctx: ResolverContext, typeName: string): TypeInfo {
    const cleaned = typeName.replace(/\?+$/, "");
    if (PRIMITIVES.has(cleaned)) return { typeName };
    if (cleaned.startsWith("List<") || cleaned.startsWith("Dict<") || cleaned.startsWith("FinalList<") || cleaned.startsWith("FinalDict<")) {
        return { typeName };
    }
    if (cleaned.startsWith("tuple[")) return { typeName };
    // `Heap<T, Compare>` still names the user class `Heap`; looking up the
    // full rendered type would lose the members of generic classes.
    const open = cleaned.indexOf("<");
    const base = open > 0 ? cleaned.slice(0, open).trim() : cleaned;
    const classInfo = findClass(ctx, base);
    if (classInfo) return { classInfo, typeName };
    return { typeName };
}

function typeOfNode(
    ctx: ResolverContext,
    node: AstNode | undefined,
    offset: number,
): TypeInfo {
    if (!node) return {};
    switch (node.kind) {
        case "identifier": {
            const resolved = resolveName(ctx, node.name, node.start, node.parent);
            if (!resolved) return {};
            if (resolved.module) return { module: resolved.module };
            if (resolved.classInfo) return { classInfo: resolved.classInfo, typeName: resolved.classInfo.name };
            if (resolved.decl) {
                if (resolved.decl.kind === "class" || resolved.decl.kind === "struct" || resolved.decl.kind === "interface") {
                    const classInfo = findClass(ctx, resolved.decl.name);
                    return classInfo ? { classInfo, typeName: classInfo.name } : { typeName: resolved.decl.name };
                }
                if (resolved.decl.kind === "enum") {
                    return { typeName: resolved.decl.name };
                }
                return typeInfoForName(ctx, resolved.decl.typeName ?? "any");
            }
            return {};
        }
        case "self":
        case "other": {
            const classInfo = enclosingClass(ctx.file, node);
            return classInfo ? { classInfo, typeName: classInfo.name } : {};
        }
        case "super": {
            const classInfo = enclosingClass(ctx.file, node);
            const base = classInfo?.bases[0];
            if (base) return typeInfoForName(ctx, base);
            return {};
        }
        case "type":
            // `List()` / `List<T>()` are parsed as a type used as an
            // expression. Its type is the type written before the `()`.
            return typeInfoForName(ctx, typeRefToString(node));
        case "new": {
            const classInfo = findClass(ctx, node.type.name);
            const typeName = typeRefToString(node.type);
            return classInfo ? { classInfo, typeName } : typeInfoForName(ctx, typeName);
        }
        case "cast":
            return typeInfoForName(ctx, node.type.name);
        case "literal": {
            const map: Record<string, string> = {
                number: "int",
                float: "double",
                string: "string",
                char: "char",
                bool: "bool",
                interp: "string",
            };
            return { typeName: map[node.literalKind] ?? "any" };
        }
        case "list":
            return { typeName: "List<any>" };
        case "dict":
            return { typeName: "Dict<any, any>" };
        case "index": {
            const objectType = typeOfNode(ctx, node.object, offset);
            const match = /^List<(.+)>$/.exec(objectType.typeName ?? "");
            if (match) return typeInfoForName(ctx, match[1]);
            return {};
        }
        case "call": {
            const callee = node.callee;
            if (callee.kind === "memberAccess") {
                const objectType = typeOfNode(ctx, callee.object, offset);
                if (objectType.classInfo) {
                    const members = membersOfClass(ctx, objectType.classInfo, callee.member);
                    if (members.length > 0) {
                        const method = members.find((m) => m.kind === "method" || m.kind === "function");
                        if (method) return typeInfoForName(ctx, method.returnType ?? "any");
                    }
                }
                if (objectType.module?.file) {
                    const members = objectType.module.file.topLevel.get(callee.member);
                    if (members && members.length > 0) {
                        return typeInfoForName(ctx, members[0].returnType ?? "any");
                    }
                }
                if (objectType.typeName) {
                    const method = builtinMethodFor(objectType.typeName, callee.member);
                    if (method) {
                        const returnType = builtinMethodReturnType(method);
                        if (returnType) return typeInfoForName(ctx, returnType);
                    }
                }
            } else if (callee.kind === "identifier") {
                const resolved = resolveName(ctx, callee.name, callee.start, callee.parent);
                if (resolved?.decl) return typeInfoForName(ctx, resolved.decl.returnType ?? resolved.decl.typeName ?? "any");
            }
            return {};
        }
        case "memberAccess": {
            const objectType = typeOfNode(ctx, node.object, offset);
            if (objectType.classInfo) {
                const members = membersOfClass(ctx, objectType.classInfo, node.member);
                if (members.length > 0) return typeInfoForName(ctx, members[0].typeName ?? "any");
            }
            if (objectType.module?.file) {
                const members = objectType.module.file.topLevel.get(node.member);
                if (members && members.length > 0) return typeInfoForName(ctx, members[0].typeName ?? "any");
            }
            return {};
        }
        case "binary":
            return typeOfNode(ctx, node.left, offset);
        case "ternary":
            return typeOfNode(ctx, node.whenTrue, offset);
        case "assignment":
            return typeOfNode(ctx, node.value, offset);
        default:
            return {};
    }
}

export function typeOfExpression(
    ctx: ResolverContext,
    node: AstNode | undefined,
    offset: number,
): TypeInfo {
    return typeOfNode(ctx, node, offset);
}

/** Resolves the expression that ends right before `endOffset` (used for `foo.` completion). */
export function typeBeforeOffset(
    ctx: ResolverContext,
    endOffset: number,
): TypeInfo | undefined {
    const tokens = chainBefore(ctx.file, endOffset);
    if (tokens.length === 0) return undefined;
    const chainName = tokens.map((t) => t.value).join(".");
    const alias = moduleAlias(ctx, chainName);
    if (alias) return { module: alias };
    let current: TypeInfo | undefined;
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (i === 0) {
            if (token.kind === TokenKind.KwSelf || token.kind === TokenKind.KwOther) {
                const classInfo = enclosingClass(ctx.file, nodeAt(ctx.file, token.start));
                if (classInfo) current = { classInfo, typeName: classInfo.name };
                continue;
            }
            if (token.kind === TokenKind.KwSuper) {
                const classInfo = enclosingClass(ctx.file, nodeAt(ctx.file, token.start));
                current = classInfo?.bases[0] ? typeInfoForName(ctx, classInfo.bases[0]) : undefined;
                continue;
            }
            const resolved = resolveName(ctx, token.value, token.start, nodeAt(ctx.file, token.start));
            if (!resolved) return undefined;
            if (resolved.module) current = { module: resolved.module };
            else if (resolved.classInfo) current = { classInfo: resolved.classInfo };
            else if (resolved.decl) {
                if (resolved.decl.kind === "class" || resolved.decl.kind === "struct" || resolved.decl.kind === "interface") {
                    const classInfo = findClass(ctx, resolved.decl.name);
                    current = classInfo ? { classInfo } : { typeName: resolved.decl.name };
                } else if (resolved.decl.kind === "enum") {
                    current = { typeName: resolved.decl.name };
                } else {
                    current = typeInfoForName(ctx, resolved.decl.typeName ?? "any");
                }
            }
        } else if (current) {
            current = memberType(ctx, current, token.value);
        }
    }
    return current;
}

function memberType(ctx: ResolverContext, base: TypeInfo, name: string): TypeInfo | undefined {
    if (base.classInfo) {
        const members = membersOfClass(ctx, base.classInfo, name);
        if (members.length > 0) return typeInfoForName(ctx, members[0].typeName ?? "any");
        return undefined;
    }
    if (base.module?.file) {
        const members = base.module.file.topLevel.get(name);
        if (members && members.length > 0) {
            const decl = members[0];
            if (decl.kind === "class" || decl.kind === "struct" || decl.kind === "interface") {
                const classInfo = base.module.file.classes.get(decl.name);
                return classInfo ? { classInfo } : { typeName: decl.name };
            }
            if (decl.kind === "enum") return { typeName: decl.name };
            return typeInfoForName(ctx, decl.typeName ?? "any");
        }
        const classInfo = base.module.file.classes.get(name);
        if (classInfo) return { classInfo, typeName: classInfo.name };
        return undefined;
    }
    return undefined;
}

/** Members offered after `base.`; classes and modules both supported. */
export function membersForType(ctx: ResolverContext, base: TypeInfo | undefined): DeclInfo[] {
    if (!base) return [];
    if (base.classInfo) return allMembers(ctx, base.classInfo);
    if (base.module?.file) {
        const result: DeclInfo[] = [];
        for (const declarations of base.module.file.topLevel.values()) result.push(...declarations);
        for (const enumInfo of base.module.file.enums.values()) {
            result.push(enumInfo.decl);
            for (const member of enumInfo.members.values()) result.push(member);
        }
        return result;
    }
    return [];
}

/**
 * All declarations a call expression may target (overloads included).
 * Used by signature help, arity checks and hover.
 */
export function callCandidates(
    ctx: ResolverContext,
    callee: Expression,
    offset: number,
): DeclInfo[] {
    if (callee.kind === "memberAccess") {
        const objectType = typeOfExpression(ctx, callee.object, offset);
        if (objectType.classInfo) {
            const overloads = membersOfClass(ctx, objectType.classInfo, callee.member);
            if (overloads.length > 0) return overloads;
        }
        if (objectType.module?.file) {
            const overloads = objectType.module.file.topLevel.get(callee.member) ?? [];
            if (overloads.length > 0) return overloads;
        }
        return [];
    }
    if (callee.kind !== "identifier") return [];
    const resolved = resolveName(ctx, callee.name, callee.start, nodeAt(ctx.file, callee.start));
    if (!resolved || resolved.module) return [];
    const decl = resolved.decl ?? resolved.classInfo?.decl;
    if (!decl) return [];

    if (decl.ownerClass) {
        const classInfo = ctx.file.classes.get(decl.ownerClass) ?? findClass(ctx, decl.ownerClass);
        const overloads = classInfo?.members.get(decl.name);
        if (overloads && overloads.length > 0) return overloads;
    }
    if (decl.kind === "class" || decl.kind === "struct" || decl.kind === "interface") {
        const classInfo = findClass(ctx, decl.name);
        return classInfo?.members.get("_init_") ?? [];
    }
    const local = ctx.file.topLevel.get(decl.name);
    if (local && local.length > 0) return local;
    if (decl.moduleId) {
        const module = ctx.imports.modules.find((m) => m.id === decl.moduleId);
        const overloads = module?.file?.topLevel.get(decl.name);
        if (overloads && overloads.length > 0) return overloads;
    }
    for (const module of ctx.imports.flatModules) {
        const overloads = module.file?.topLevel.get(decl.name);
        if (overloads && overloads.length > 0) return overloads;
    }
    return [decl];
}

/** Finds the declaration whose name token is exactly at `offset`. */
export function declarationAtToken(ctx: ResolverContext, token: Token): DeclInfo | undefined {
    return ctx.file.byNameOffset.get(token.start);
}

/** Resolves the symbol under the cursor, declaration sites included. */
export function resolveAt(
    ctx: ResolverContext,
    offset: number,
): { token?: Token; symbol?: ResolvedSymbol; type?: TypeInfo } {
    const token = tokenAt(ctx.file, offset);
    if (!token) return {};

    const declaration = declarationAtToken(ctx, token);
    if (declaration) return { token, symbol: { kind: "decl", decl: declaration } };

    if (token.kind === TokenKind.KwSelf) {
        const classInfo = enclosingClass(ctx.file, nodeAt(ctx.file, offset));
        if (classInfo) return { token, symbol: { kind: "type", classInfo, decl: classInfo.decl } };
        return { token };
    }

    const node = nodeAt(ctx.file, offset);
    const memberAccess = findMemberAccessForToken(ctx.file, token);
    if (memberAccess) {
        const objectType = typeOfExpression(ctx, memberAccess.object, offset);
        if (objectType.classInfo) {
            const members = membersOfClass(ctx, objectType.classInfo, memberAccess.member);
            if (members.length > 0) return { token, symbol: { kind: "decl", decl: members[0] }, type: objectType };
        }
        if (objectType.module?.file) {
            const members = objectType.module.file.topLevel.get(memberAccess.member);
            if (members && members.length > 0) return { token, symbol: { kind: "decl", decl: members[0] }, type: objectType };
            const classInfo = objectType.module.file.classes.get(memberAccess.member);
            if (classInfo) return { token, symbol: { kind: "type", classInfo, decl: classInfo.decl }, type: objectType };
        }
        return { token, type: objectType };
    }

    if (token.kind === TokenKind.Identifier) {
        const resolved = resolveName(ctx, token.value, token.start, node);
        if (resolved) return { token, symbol: resolved };
        // Type references (`List<Foo>`, parameters, casts).
        const typeRef = findTypeRefForToken(ctx.file, token);
        if (typeRef) {
            const className = typeRef.name.split(".").pop() ?? typeRef.name;
            const classInfo = findClass(ctx, className);
            if (classInfo) return { token, symbol: { kind: "type", classInfo, decl: classInfo.decl } };
            const enumInfo = findEnumInContext(ctx, className);
            if (enumInfo) return { token, symbol: { kind: "type", decl: enumInfo.decl } };
        }
    }

    return { token };
}

export function nodeAt(file: FileDeclarations, offset: number): AstNode | undefined {
    // `nodeAtOffset` descends with a binary search over ordered children;
    // walking the whole tree per lookup made `references` quadratic.
    return nodeAtOffset(file.program, offset);
}

function findMemberAccessForToken(file: FileDeclarations, token: Token): import("../parser/ast").MemberAccess | undefined {
    // Walking up from the token is O(depth); scanning the whole tree here made
    // `references` / rename quadratic on files with many occurrences.
    for (let node = nodeAt(file, token.start); node; node = node.parent) {
        if (node.kind === "memberAccess" && node.memberToken.start === token.start) return node;
    }
    return undefined;
}

export function memberAccessForToken(
    file: FileDeclarations,
    token: Token,
): import("../parser/ast").MemberAccess | undefined {
    return findMemberAccessForToken(file, token);
}

function findTypeRefForToken(file: FileDeclarations, token: Token): TypeRef | undefined {
    for (let node = nodeAt(file, token.start); node; node = node.parent) {
        if (node.kind === "type" && node.segmentTokens.some((t) => t.start === token.start)) return node;
    }
    return undefined;
}

export function locationOf(decl: DeclInfo): { uri: string; start: number; end: number } {
    return { uri: decl.uri, start: decl.nameStart, end: decl.nameEnd };
}

/** Converts an offset in a file to an LSP position. */
export function positionOf(index: LineIndex, offset: number): { line: number; character: number } {
    const position = index.positionAt(offset);
    return { line: position.line, character: position.character };
}

export function signatureOf(decl: DeclInfo): string {
    if (decl.params) {
        const params = decl.params.map(renderParamInfo).join(", ");
        const prefix =
            decl.kind === "constructor"
                ? decl.ownerClass ?? decl.name
                : `${decl.returnType ?? "void"} ${decl.name}`;
        return `${prefix}(${params})${decl.isConst ? " const" : ""}`;
    }
    return decl.detail;
}

export function renderParamInfo(param: ParamInfo): string {
    let text = param.typeName;
    if (param.isRef) text = `ref ${text}`;
    if (param.defaultValue) return `${text} ${param.name} = ${param.defaultValue}`;
    return `${text} ${param.name}`;
}

export function uriForPath(filePath: string): string {
    return URI.file(filePath).toString();
}
