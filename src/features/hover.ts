import { Hover, MarkupKind } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ModuleInfo, ProjectIndex } from "../index/project";
import { ResolverContext, resolveAt, resolverFor, signatureOf } from "../analysis/resolve";
import { toRange } from "../analysis/diagnostics";
import { builtinContainerName, builtinMethodFor } from "../analysis/builtin-members";
import { DocLinkTarget, resolveDocLink } from "../analysis/doc-links";
import { docCodeRegions } from "../analysis/doc-markdown";
import { BUILTIN_TYPE_KEYWORDS, TokenKind } from "../lexer/token";

const BUILTIN_TYPE_HOVERS: Record<string, { description: string; cpp?: string }> = {
    int: { description: "Signed integer.", cpp: "int" },
    int8: { description: "8-bit signed integer; range -128..127.", cpp: "int8_t" },
    int16: { description: "16-bit signed integer; range -32768..32767.", cpp: "int16_t" },
    int32: { description: "32-bit signed integer.", cpp: "int32_t" },
    int64: { description: "64-bit signed integer.", cpp: "int64_t" },
    uint8: { description: "8-bit unsigned integer; range 0..255.", cpp: "uint8_t" },
    uint16: { description: "16-bit unsigned integer.", cpp: "uint16_t" },
    uint32: { description: "32-bit unsigned integer.", cpp: "uint32_t" },
    uint64: { description: "64-bit unsigned integer.", cpp: "uint64_t" },
    byte: { description: "8-bit unsigned integer; alias of `uint8`.", cpp: "uint8_t" },
    float: { description: "Single-precision floating point.", cpp: "float" },
    double: { description: "Double-precision floating point.", cpp: "double" },
    string: { description: "UTF-8 string.", cpp: "vox::String" },
    bool: { description: "Boolean value.", cpp: "bool" },
    char: { description: "Character value.", cpp: "char" },
    void: { description: "No value." },
    any: { description: "Dynamic value.", cpp: "vox::Any" },
    List: { description: "Mutable built-in list: `List<T>`." },
    FinalList: { description: "Read-only built-in list: `FinalList<T>`." },
    Dict: { description: "Mutable built-in dictionary: `Dict<K, V>`." },
    FinalDict: { description: "Read-only built-in dictionary: `FinalDict<K, V>`." },
    tuple: { description: "Fixed-size built-in tuple: `Tuple<...>` / `tuple[...]`." },
};

export function hoverAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): Hover | null {
    const ctx = resolverFor(project, file);
    const linkHover = docLinkHover(ctx, offset);
    if (linkHover) {
        return {
            contents: { kind: MarkupKind.Markdown, value: linkHover.value },
            range: toRange(file.index, linkHover.start, linkHover.end),
        };
    }
    const { token, symbol, type } = resolveAt(ctx, offset);
    if (!token) return null;

    let value: string | undefined;
    const builtinMethod = type ? builtinMethodFor(type.typeName, token.text) : undefined;
    if (symbol?.kind === "module" && symbol.module) {
        value = renderModuleHover(symbol.module);
    } else if (symbol?.kind === "type" && symbol.classInfo) {
        value = renderDeclarationHover(ctx, symbol.classInfo.decl);
    } else if (symbol?.decl) {
        value = renderDeclarationHover(ctx, symbol.decl);
    } else if (type?.classInfo) {
        value = renderDeclarationHover(ctx, type.classInfo.decl);
    } else if (builtinMethod && type?.typeName) {
        const container = builtinContainerName(type.typeName);
        const prototypes = builtinMethod.detail.split(" / ").join("\n");
        value = `\`\`\`vox\n${prototypes}\n\`\`\`\n\nBuilt-in ${container} method.`;
    } else if (BUILTIN_TYPE_KEYWORDS.has(token.kind) || token.kind === TokenKind.KwTuple) {
        value = renderBuiltinTypeHover(token.text);
    } else if (type?.typeName) {
        value = `\`\`\`vox\n${type.typeName}\n\`\`\``;
    }

    if (!value) return null;
    return {
        contents: { kind: MarkupKind.Markdown, value },
        range: toRange(file.index, token.start, token.end),
    };
}

function docLinkHover(
    ctx: ResolverContext,
    offset: number,
): { start: number; end: number; value: string } | undefined {
    for (const comment of ctx.file.comments) {
        if (!comment.doc || offset < comment.start || offset >= comment.end) continue;
        for (const region of docCodeRegions(comment, ctx.file.text)) {
            if (region.kind !== "link" || offset < region.start || offset >= region.end) continue;
            const resolution = resolveDocLink(ctx, comment, region.start, region.end);
            if (!resolution) continue;
            const value = renderDocLinkHover(ctx, resolution.target);
            if (value) return { start: region.start, end: region.end, value };
        }
    }
    return undefined;
}

function renderDocLinkHover(ctx: ResolverContext, target: DocLinkTarget): string | undefined {
    if (target.builtinType) return renderBuiltinTypeHover(target.builtinType);
    if (target.builtinMethod) {
        const prototypes = target.builtinMethod.method.detail.split(" / ").join("\n");
        return `\`\`\`vox\n${prototypes}\n\`\`\`\n\nBuilt-in ${target.builtinMethod.container} method.`;
    }
    const symbol = target.symbol;
    if (!symbol) return undefined;
    if (symbol.kind === "module" && symbol.module) return renderModuleHover(symbol.module);
    if (symbol.kind === "type" && symbol.classInfo) return renderDeclarationHover(ctx, symbol.classInfo.decl);
    if (symbol.decl) return renderDeclarationHover(ctx, symbol.decl);
    return undefined;
}

function renderBuiltinTypeHover(name: string): string {
    const info = BUILTIN_TYPE_HOVERS[name];
    const parts = [`\`\`\`vox\n${name}\n\`\`\``];
    if (info?.description) parts.push(info.description);
    if (info?.cpp) parts.push(`C++ mapping: \`${info.cpp}\``);
    return parts.join("\n\n");
}

function renderModuleHover(module: ModuleInfo): string {
    const lines: string[] = [];
    lines.push("```vox");
    lines.push(`module ${module.id}`);
    lines.push("```");
    if (module.aliases.length > 0) {
        lines.push(`Aliases: ${module.aliases.map((a) => `\`${a}\``).join(", ")}`);
    }
    lines.push(`Namespace: \`${module.namespace}\``);
    if (module.backing.length > 0) {
        lines.push(`C++ backing: ${module.backing.map((b) => `\`${b.split(/[\\/]/).pop()}\``).join(", ")}`);
    }
    lines.push(`Loaded from \`${module.path}\``);
    if (module.isFlat) lines.push("_Flat import (`using X.*` / `using Code;`)_");
    return lines.join("\n\n").replace(/\n\n```/g, "\n```");
}

function renderDeclarationHover(ctx: ResolverContext, decl: import("../index/declarations").DeclInfo): string {
    const parts: string[] = [];
    const signature = signatureOf(decl);
    const keyword =
        decl.kind === "class"
            ? "class"
            : decl.kind === "struct"
              ? "struct"
              : decl.kind === "interface"
                ? "interface"
                : decl.kind === "enum"
                  ? "enum"
                  : decl.kind === "signal"
                    ? "signal"
                    : undefined;
    const code = keyword ? `${keyword} ${decl.name}` : signature;
    parts.push(`\`\`\`vox\n${code}\n\`\`\``);

    if (decl.doc) parts.push(decl.doc);

    // Overloads: show the other signatures for the same name.
    const overloads = overloadsOf(ctx, decl);
    if (overloads.length > 0) {
        parts.push(
            ["Other overloads:", ...overloads.map((o) => `- \`${signatureOf(o)}\``)].join("\n"),
        );
    }

    const origin: string[] = [];
    if (decl.ownerClass) origin.push(`member of \`${decl.ownerClass}\``);
    if (decl.moduleId) origin.push(`module \`${decl.moduleId}\``);
    origin.push(`\`${decl.filePath.split(/[\\/]/).pop()}\``);
    parts.push(`---\n${origin.join(" · ")}`);
    return parts.join("\n\n");
}

function overloadsOf(
    ctx: ResolverContext,
    decl: import("../index/declarations").DeclInfo,
): import("../index/declarations").DeclInfo[] {
    const candidates =
        ctx.file.topLevel.get(decl.name) ??
        (decl.ownerClass ? ctx.file.classes.get(decl.ownerClass)?.members.get(decl.name) : undefined);
    if (!candidates) return [];
    return candidates.filter((c) => c !== decl && c.params && decl.params);
}
