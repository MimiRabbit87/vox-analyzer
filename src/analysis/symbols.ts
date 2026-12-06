import { DocumentSymbol, SymbolKind } from "vscode-languageserver";
import { LineIndex } from "../lexer/line-index";
import {
    AstNode,
    ClassDecl,
    ConstructorDecl,
    EnumDecl,
    FieldDecl,
    FunctionDecl,
    NamespaceDecl,
    Program,
    SignalDecl,
    Statement,
    VariableDecl,
    forEachChild,
} from "../parser/ast";

function range(index: LineIndex, node: AstNode) {
    const start = index.positionAt(node.start);
    const end = index.positionAt(node.end);
    return {
        start: { line: start.line, character: start.character },
        end: { line: end.line, character: end.character },
    };
}

function selection(index: LineIndex, node: { start: number; end: number }) {
    const start = index.positionAt(node.start);
    const end = index.positionAt(Math.max(node.end, node.start + 1));
    return {
        start: { line: start.line, character: start.character },
        end: { line: end.line, character: end.character },
    };
}

function functionSymbol(decl: FunctionDecl | ConstructorDecl, index: LineIndex): DocumentSymbol {
    const params = decl.params
        .map((p) => `${p.type?.name ?? "any"} ${p.name}`)
        .join(", ");
    const returnType = decl.returnType?.name ?? "void";
    return {
        name: decl.name,
        detail: `${returnType} ${decl.name}(${params})`,
        kind: decl.kind === "constructor" ? SymbolKind.Constructor : SymbolKind.Function,
        range: range(index, decl),
        selectionRange: selection(index, decl.nameToken),
        children: undefined,
    };
}

function variableSymbols(decl: VariableDecl, index: LineIndex): DocumentSymbol[] {
    return decl.declarators.map((declarator) => ({
        name: declarator.name,
        detail: decl.type?.name,
        kind: SymbolKind.Variable,
        range: range(index, declarator),
        selectionRange: selection(index, declarator.nameToken),
    }));
}

function fieldSymbols(decl: FieldDecl, index: LineIndex): DocumentSymbol[] {
    return decl.declarators.map((declarator) => ({
        name: declarator.name,
        detail: decl.type?.name,
        kind: SymbolKind.Field,
        range: range(index, declarator),
        selectionRange: selection(index, declarator.nameToken),
    }));
}

function classSymbol(decl: ClassDecl, index: LineIndex): DocumentSymbol {
    const children: DocumentSymbol[] = [];
    for (const member of decl.members) {
        children.push(...memberSymbols(member, index));
    }
    return {
        name: decl.name,
        detail:
            decl.classKind +
            (decl.bases.length > 0 ? ` : ${decl.bases.map((b) => b.name).join(", ")}` : ""),
        kind:
            decl.classKind === "struct"
                ? SymbolKind.Struct
                : decl.classKind === "interface"
                  ? SymbolKind.Interface
                  : SymbolKind.Class,
        range: range(index, decl),
        selectionRange: selection(index, decl.nameToken),
        children,
    };
}

function memberSymbols(member: AstNode, index: LineIndex): DocumentSymbol[] {
    switch (member.kind) {
        case "field":
            return fieldSymbols(member, index);
        case "function":
        case "constructor":
            return [functionSymbol(member, index)];
        case "class":
            return [classSymbol(member, index)];
        case "enum":
            return [enumSymbol(member, index)];
        case "signal":
            return [signalSymbol(member, index)];
        case "variable":
            return variableSymbols(member, index);
        default:
            return [];
    }
}

function enumSymbol(decl: EnumDecl, index: LineIndex): DocumentSymbol {
    return {
        name: decl.name,
        detail: "enum",
        kind: SymbolKind.Enum,
        range: range(index, decl),
        selectionRange: selection(index, decl.nameToken),
        children: decl.members.map((member) => ({
            name: member.name,
            kind: SymbolKind.EnumMember,
            range: range(index, member),
            selectionRange: selection(index, member.nameToken),
        })),
    };
}

function signalSymbol(decl: SignalDecl, index: LineIndex): DocumentSymbol {
    return {
        name: decl.name,
        detail: "signal",
        kind: SymbolKind.Event,
        range: range(index, decl),
        selectionRange: selection(index, decl.nameToken),
    };
}

function namespaceSymbol(decl: NamespaceDecl, index: LineIndex): DocumentSymbol {
    const children: DocumentSymbol[] = [];
    for (const statement of decl.body) {
        children.push(...statementSymbols(statement, index));
    }
    return {
        name: decl.name,
        detail: "namespace",
        kind: SymbolKind.Namespace,
        range: range(index, decl),
        selectionRange: selection(index, decl.nameToken),
        children,
    };
}

function statementSymbols(statement: Statement, index: LineIndex): DocumentSymbol[] {
    switch (statement.kind) {
        case "class":
            return [classSymbol(statement, index)];
        case "enum":
            return [enumSymbol(statement, index)];
        case "function":
        case "constructor":
            return [functionSymbol(statement, index)];
        case "variable":
            return variableSymbols(statement, index);
        case "field":
            return fieldSymbols(statement, index);
        case "namespace":
            return [namespaceSymbol(statement, index)];
        case "signal":
            return [signalSymbol(statement, index)];
        case "extern":
            return statement.body.flatMap((decl) =>
                decl.kind === "function" || decl.kind === "constructor"
                    ? [functionSymbol(decl, index)]
                    : [],
            );
        default:
            return [];
    }
}

/** Builds the hierarchical symbol tree shown in the outline view. */
export function documentSymbols(program: Program, index: LineIndex): DocumentSymbol[] {
    const symbols: DocumentSymbol[] = [];
    for (const statement of program.body) {
        symbols.push(...statementSymbols(statement, index));
    }
    return symbols;
}

/** Flat list of declared names, used by completion and the symbol index. */
export function collectDeclaredNames(program: Program): { name: string; node: AstNode }[] {
    const result: { name: string; node: AstNode }[] = [];
    const visit = (node: AstNode): void => {
        switch (node.kind) {
            case "class":
            case "enum":
            case "namespace":
            case "signal":
                result.push({ name: node.name, node });
                break;
            case "function":
            case "constructor":
                result.push({ name: node.name, node });
                break;
            case "variable":
            case "field":
                for (const declarator of node.declarators) {
                    result.push({ name: declarator.name, node: declarator });
                }
                break;
            default:
                break;
        }
        forEachChild(node, visit);
    };
    visit(program);
    return result;
}
