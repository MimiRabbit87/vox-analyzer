import { URI } from "vscode-uri";
import { LineIndex } from "../lexer/line-index";
import { CommentToken, Token } from "../lexer/token";
import {
    AstNode,
    ClassDecl,
    ConstructorDecl,
    EnumDecl,
    Expression,
    FieldDecl,
    FunctionDecl,
    Param,
    Program,
    SignalDecl,
    Statement,
    TypeRef,
    UsingDecl,
    VariableDecl,
    forEachChild,
} from "../parser/ast";
import { ParseError, parse } from "../parser/parser";
import { lex } from "../lexer/lexer";
import { LexError } from "../lexer/token";

export type DeclKind =
    | "class"
    | "struct"
    | "interface"
    | "enum"
    | "enumMember"
    | "function"
    | "constructor"
    | "method"
    | "field"
    | "variable"
    | "param"
    | "signal"
    | "namespace"
    | "module";

export interface DeclInfo {
    kind: DeclKind;
    name: string;
    uri: string;
    filePath: string;
    /** Offsets of the declaration's name token. */
    nameStart: number;
    nameEnd: number;
    /** Offsets of the whole declaration. */
    start: number;
    end: number;
    /** Rendered signature, e.g. `int range(int startOrN, int end = 0)`. */
    detail: string;
    doc?: string;
    typeName?: string;
    returnType?: string;
    access?: "public" | "private" | "protected" | "friend";
    isStatic?: boolean;
    isConst?: boolean;
    /** `abstract` member or class; abstract members must be implemented. */
    isAbstract?: boolean;
    ownerClass?: string;
    moduleId?: string;
    /** Parameters for functions/methods; used by signature help. */
    params?: ParamInfo[];
}

export interface ParamInfo {
    name: string;
    typeName: string;
    defaultValue?: string;
    isRef: boolean;
    isConst: boolean;
    isRest: boolean;
    isPositionalOnly: boolean;
    isNamedOnly: boolean;
}

export interface ClassInfo {
    name: string;
    kind: "class" | "struct" | "interface";
    decl: DeclInfo;
    members: Map<string, DeclInfo[]>;
    fields: DeclInfo[];
    methods: DeclInfo[];
    bases: string[];
    doc?: string;
    moduleId?: string;
    /** True for an `Append class` block, which only adds methods to a host. */
    isAppend?: boolean;
    /** True when the class allowed itself to be extended (`CanAppend class`). */
    isCanAppend?: boolean;
}

export interface EnumInfo {
    decl: DeclInfo;
    members: Map<string, DeclInfo>;
}

export interface FileDeclarations {
    path: string;
    uri: string;
    text: string;
    index: LineIndex;
    tokens: Token[];
    comments: CommentToken[];
    program: Program;
    using: UsingDecl[];
    topLevel: Map<string, DeclInfo[]>;
    classes: Map<string, ClassInfo>;
    enums: Map<string, EnumInfo>;
    /** name-token start offset -> declaration (for "hover/go-to-def on the name itself"). */
    byNameOffset: Map<number, DeclInfo>;
    errors: (LexError | ParseError)[];
}

const KIND_ORDER: DeclKind[] = [
    "class",
    "struct",
    "interface",
    "enum",
    "function",
    "constructor",
    "method",
    "field",
    "variable",
    "param",
    "signal",
    "namespace",
    "module",
    "enumMember",
];

export function typeRefToString(type: TypeRef | undefined): string {
    if (!type) return "any";
    let text = type.name;
    if (type.name === "List" && type.args.length === 1 && type.args[0]?.start < type.start) {
        // Synthesised from `T[]`.
        text = `${typeRefToString(type.args[0])}[]`;
    } else if (type.args.length > 0) {
        text = `${type.name}<${type.args.map(typeRefToString).join(", ")}>`;
    }
    if (type.name === "tuple" && type.args.length > 0) {
        text = `tuple[${type.args.map(typeRefToString).join(", ")}]`;
    }
    return type.nullable ? `${text}?` : text;
}

function renderParam(param: Param): string {
    let text = typeRefToString(param.type);
    if (param.isRef) text = `ref ${text}`;
    if (param.isConst) text = `const ${text}`;
    if (param.defaultValue) text = `${text} ${param.name} = ${renderExpression(param.defaultValue)}`;
    else text = `${text} ${param.name}`;
    if (param.namedOnly) text = `*${text}`;
    return text;
}

/** Compact re-rendering of a parameter list, keeping the compiler's markers. */
export function renderParams(params: readonly Param[]): string {
    const parts: string[] = [];
    let sawPositionalMarker = false;
    for (const param of params) {
        if (param.namedOnly && !parts.includes("*")) parts.push("*");
        parts.push(renderParam(param));
        if (param.positionalOnly && !sawPositionalMarker) {
            parts.push("/");
            sawPositionalMarker = true;
        }
    }
    return parts.join(", ");
}

function renderExpression(expression: Expression): string {
    switch (expression.kind) {
        case "literal":
            if (expression.literalKind === "string" || expression.literalKind === "interp") {
                return JSON.stringify(expression.value);
            }
            if (expression.literalKind === "char") return `'${expression.value}'`;
            return expression.value;
        case "identifier":
            return expression.name;
        case "memberAccess":
            return `${renderExpression(expression.object)}.${expression.member}`;
        case "list":
            return `[${expression.elements.map(renderExpression).join(", ")}]`;
        case "dict":
            return `{${expression.entries.map((e) => `${renderExpression(e.key)}: ${renderExpression(e.value)}`).join(", ")}}`;
        case "call":
            return `${renderExpression(expression.callee)}(${expression.args.map((a) => renderExpression(a.value)).join(", ")})`;
        case "new":
            return `new ${typeRefToString(expression.type)}(...)`;
        case "cast":
            return `(${typeRefToString(expression.type)})${renderExpression(expression.expression)}`;
        case "unary":
            return `${expression.operator}${renderExpression(expression.operand)}`;
        case "binary":
            return `${renderExpression(expression.left)} ${expression.operator} ${renderExpression(expression.right)}`;
        case "postfix":
            return `${renderExpression(expression.operand)}${expression.operator}`;
        case "self":
            return "self";
        case "super":
            return "super";
        case "other":
            return "other";
        default:
            return "...";
    }
}

function accessOf(node: { access?: "public" | "private" | "protected" | "friend" }): string | undefined {
    return node.access;
}

function makeDecl(
    filePath: string,
    uri: string,
    kind: DeclKind,
    name: string,
    nameToken: { start: number; end: number },
    node: AstNode,
    detail: string,
    doc?: string,
): DeclInfo {
    return {
        kind,
        name,
        uri,
        filePath,
        nameStart: nameToken.start,
        nameEnd: nameToken.end,
        start: node.start,
        end: node.end,
        detail,
        doc,
    };
}

function signatureOfFunction(decl: FunctionDecl | ConstructorDecl, owner?: ClassDecl): string {
    const modifiers: string[] = [];
    if (decl.access) modifiers.push(decl.access);
    if (decl.isStatic) modifiers.push("static");
    if (decl.isAbstract) modifiers.push("abstract");
    if (decl.isOverride) modifiers.push("override");
    const params = renderParams(decl.params);
    let result: string;
    if (decl.kind === "constructor") {
        result = `${owner?.name ?? decl.name}(${params})`;
    } else {
        result = `${typeRefToString(decl.returnType)} ${decl.name}(${params})`;
    }
    if (decl.isConst) result += " const";
    return [...modifiers, result].join(" ");
}

function paramsOfFunction(decl: FunctionDecl | ConstructorDecl): ParamInfo[] {
    return decl.params.map((param) => ({
        name: param.name,
        typeName: typeRefToString(param.type),
        defaultValue: param.defaultValue ? renderExpression(param.defaultValue) : undefined,
        isRef: param.isRef,
        isConst: param.isConst,
        isRest: param.isRest,
        isPositionalOnly: param.positionalOnly,
        isNamedOnly: param.namedOnly,
    }));
}

function collectUsing(program: Program): UsingDecl[] {
    const result: UsingDecl[] = [];
    const visit = (node: AstNode): void => {
        if (node.kind === "using") {
            result.push(node);
            return;
        }
        forEachChild(node, visit);
    };
    visit(program);
    return result;
}

function buildClass(
    decl: ClassDecl,
    filePath: string,
    uri: string,
    moduleId: string | undefined,
): ClassInfo {
    const classDecl: DeclInfo = {
        ...makeDecl(
            filePath,
            uri,
            decl.classKind === "struct" ? "struct" : decl.classKind === "interface" ? "interface" : "class",
            decl.name,
            decl.nameToken,
            decl,
            `${decl.classKind} ${decl.name}${decl.bases.length ? `(${decl.bases.map((b) => b.name).join(", ")})` : ""}`,
            decl.doc,
        ),
        moduleId,
    };
    const info: ClassInfo = {
        name: decl.name,
        kind: decl.classKind,
        decl: classDecl,
        members: new Map(),
        fields: [],
        methods: [],
        bases: decl.bases.map((b) => b.name),
        doc: decl.doc,
        moduleId,
        isAppend: decl.isAppend,
        isCanAppend: decl.isCanAppend,
    };
    classDecl.isAbstract = decl.isAbstract;

    const addMember = (member: DeclInfo): void => {
        const list = info.members.get(member.name) ?? [];
        list.push(member);
        info.members.set(member.name, list);
        if (member.kind === "field") info.fields.push(member);
        else info.methods.push(member);
    };

    for (const member of decl.members) {
        switch (member.kind) {
            case "field": {
                const field = member as FieldDecl;
                for (const declarator of field.declarators) {
                    addMember({
                        ...makeDecl(
                            filePath,
                            uri,
                            "field",
                            declarator.name,
                            declarator.nameToken,
                            declarator,
                            `${typeRefToString(field.type)} ${declarator.name}`,
                            field.doc,
                        ),
                        typeName: typeRefToString(field.type),
                        access: accessOf(field) as DeclInfo["access"],
                        isStatic: field.isStatic,
                        isConst: field.isConst,
                        isAbstract: field.isAbstract,
                        ownerClass: decl.name,
                        moduleId,
                    });
                }
                break;
            }
            case "function":
            case "constructor": {
                const fn = member as FunctionDecl | ConstructorDecl;
                const kind: DeclKind = fn.kind === "constructor" ? "constructor" : "method";
                addMember({
                    ...makeDecl(
                        filePath,
                        uri,
                        kind,
                        fn.name,
                        fn.nameToken,
                        fn,
                        signatureOfFunction(fn, decl),
                        fn.doc,
                    ),
                    typeName: typeRefToString(fn.returnType),
                    returnType: typeRefToString(fn.returnType),
                    access: accessOf(fn) as DeclInfo["access"],
                    isStatic: fn.isStatic,
                    isConst: fn.isConst,
                    // A bodyless method in a class is an abstract contract too.
                    isAbstract: fn.isAbstract || (fn.isPrototype && !fn.body),
                    ownerClass: decl.name,
                    params: paramsOfFunction(fn),
                    moduleId,
                });
                break;
            }
            case "class": {
                const nested = buildClass(member, filePath, uri, moduleId);
                addMember({ ...nested.decl, ownerClass: decl.name });
                break;
            }
            case "enum": {
                const nested = buildEnum(member, filePath, uri, moduleId);
                addMember({ ...nested.decl, ownerClass: decl.name });
                break;
            }
            case "signal": {
                const signal = member as SignalDecl;
                addMember({
                    ...makeDecl(
                        filePath,
                        uri,
                        "signal",
                        signal.name,
                        signal.nameToken,
                        signal,
                        `signal ${signal.name}(${renderParams(signal.params)})`,
                        undefined,
                    ),
                    ownerClass: decl.name,
                    moduleId,
                });
                break;
            }
            default:
                break;
        }
    }
    return info;
}

function buildEnum(
    decl: EnumDecl,
    filePath: string,
    uri: string,
    moduleId: string | undefined,
): EnumInfo {
    const enumDecl: DeclInfo = {
        ...makeDecl(filePath, uri, "enum", decl.name, decl.nameToken, decl, `enum ${decl.name}`, decl.doc),
        moduleId,
    };
    const members = new Map<string, DeclInfo>();
    for (const member of decl.members) {
        members.set(member.name, {
            ...makeDecl(
                filePath,
                uri,
                "enumMember",
                member.name,
                member.nameToken,
                member,
                `${decl.name}.${member.name}`,
            ),
            ownerClass: decl.name,
            moduleId,
        });
    }
    return { decl: enumDecl, members };
}

/** Builds the declaration tables for one parsed file. */
export function collectDeclarations(
    filePath: string,
    text: string,
    program: Program,
    tokens: Token[],
    comments: CommentToken[],
    errors: (LexError | ParseError)[],
    moduleId?: string,
): FileDeclarations {
    const uri = URI.file(filePath).toString();
    const topLevel = new Map<string, DeclInfo[]>();
    const classes = new Map<string, ClassInfo>();
    const enums = new Map<string, EnumInfo>();
    const byNameOffset = new Map<number, DeclInfo>();

    const addTop = (decl: DeclInfo): void => {
        const list = topLevel.get(decl.name) ?? [];
        list.push(decl);
        topLevel.set(decl.name, list);
        byNameOffset.set(decl.nameStart, decl);
    };

    for (const statement of program.body) {
        addStatement(
            statement,
            filePath,
            uri,
            moduleId,
            addTop,
            classes,
            enums,
            byNameOffset,
            undefined,
        );
    }

    return {
        path: filePath,
        uri,
        text,
        index: new LineIndex(text),
        tokens,
        comments,
        program,
        using: collectUsing(program),
        topLevel,
        classes,
        enums,
        byNameOffset,
        errors,
    };
}

/** Folds the members of an `Append class` block into the class it extends. */
function mergeClass(target: ClassInfo, extra: ClassInfo): void {
    for (const [name, members] of extra.members) {
        const list = target.members.get(name) ?? [];
        list.push(...members);
        target.members.set(name, list);
    }
    target.fields.push(...extra.fields);
    target.methods.push(...extra.methods);
}

function addStatement(statement: Statement,
    filePath: string,
    uri: string,
    moduleId: string | undefined,
    addTop: (decl: DeclInfo) => void,
    classes: Map<string, ClassInfo>,
    enums: Map<string, EnumInfo>,
    byNameOffset: Map<number, DeclInfo>,
    ownerClass: string | undefined,
): void {
    switch (statement.kind) {
        case "class": {
            const info = buildClass(statement, filePath, uri, moduleId);
            const existing = classes.get(info.name);
            // `Append class X` extends `X` instead of declaring a second type,
            // so its members are folded into the class the file already has.
            if (existing && (statement.isAppend || statement.isCanAppend)) {
                mergeClass(existing, info);
                for (const members of info.members.values()) {
                    for (const member of members) byNameOffset.set(member.nameStart, member);
                }
                return;
            }
            classes.set(info.name, info);
            const decl = { ...info.decl, ownerClass };
            addTop(decl);
            byNameOffset.set(decl.nameStart, decl);
            for (const members of info.members.values()) {
                for (const member of members) byNameOffset.set(member.nameStart, member);
            }
            return;
        }
        case "enum": {
            const info = buildEnum(statement, filePath, uri, moduleId);
            enums.set(info.decl.name, info);
            addTop({ ...info.decl, ownerClass });
            byNameOffset.set(info.decl.nameStart, info.decl);
            for (const member of info.members.values()) byNameOffset.set(member.nameStart, member);
            return;
        }
        case "function":
        case "constructor": {
            const fn = statement as FunctionDecl;
            const decl: DeclInfo = {
                ...makeDecl(
                    filePath,
                    uri,
                    "function",
                    fn.name,
                    fn.nameToken,
                    fn,
                    signatureOfFunction(fn),
                    fn.doc,
                ),
                returnType: typeRefToString(fn.returnType),
                typeName: typeRefToString(fn.returnType),
                access: accessOf(fn) as DeclInfo["access"],
                isStatic: fn.isStatic,
                isConst: fn.isConst,
                params: paramsOfFunction(fn),
                moduleId,
                ownerClass,
            };
            addTop(decl);
            byNameOffset.set(decl.nameStart, decl);
            return;
        }
        case "variable": {
            const variable = statement as VariableDecl;
            for (const declarator of variable.declarators) {
                const decl: DeclInfo = {
                    ...makeDecl(
                        filePath,
                        uri,
                        "variable",
                        declarator.name,
                        declarator.nameToken,
                        declarator,
                        `${typeRefToString(variable.type)} ${declarator.name}`,
                        variable.doc,
                    ),
                    typeName: typeRefToString(variable.type),
                    isConst: variable.isConst,
                    moduleId,
                    ownerClass,
                };
                addTop(decl);
                byNameOffset.set(decl.nameStart, decl);
            }
            return;
        }
        case "signal": {
            const signal = statement as SignalDecl;
            const decl: DeclInfo = {
                ...makeDecl(
                    filePath,
                    uri,
                    "signal",
                    signal.name,
                    signal.nameToken,
                    signal,
                    `signal ${signal.name}(${renderParams(signal.params)})`,
                ),
                moduleId,
                ownerClass,
            };
            addTop(decl);
            byNameOffset.set(decl.nameStart, decl);
            return;
        }
        case "namespace": {
            const decl: DeclInfo = {
                ...makeDecl(filePath, uri, "namespace", statement.name, statement.nameToken, statement, `namespace ${statement.name}`),
                moduleId,
                ownerClass,
            };
            addTop(decl);
            byNameOffset.set(decl.nameStart, decl);
            for (const child of statement.body) {
                addStatement(child, filePath, uri, moduleId, addTop, classes, enums, byNameOffset, statement.name);
            }
            return;
        }
        case "extern": {
            for (const declaration of statement.body) {
                addStatement(
                    declaration as Statement,
                    filePath,
                    uri,
                    moduleId,
                    addTop,
                    classes,
                    enums,
                    byNameOffset,
                    ownerClass,
                );
            }
            return;
        }
        default:
            return;
    }
}

/** Parses a Vox file from disk into declarations. */
export function analyzeFile(filePath: string, text: string, moduleId?: string): FileDeclarations {
    const lexed = lex(text);
    const parsed = parse(text, lexed.tokens, lexed.comments);
    return collectDeclarations(
        filePath,
        text,
        parsed.program,
        lexed.tokens,
        lexed.comments,
        [...lexed.errors, ...parsed.errors],
        moduleId,
    );
}

export function compareDeclKind(a: DeclKind, b: DeclKind): number {
    return KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b);
}

