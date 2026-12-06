import { Hover, MarkupKind } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ModuleInfo, ProjectIndex } from "../index/project";
import { ResolverContext, resolveAt, resolverFor, signatureOf } from "../analysis/resolve";
import { toRange } from "../analysis/diagnostics";

export function hoverAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): Hover | null {
    const ctx = resolverFor(project, file);
    const { token, symbol, type } = resolveAt(ctx, offset);
    if (!token) return null;

    let value: string | undefined;
    if (symbol?.kind === "module" && symbol.module) {
        value = renderModuleHover(ctx, symbol.module);
    } else if (symbol?.kind === "type" && symbol.classInfo) {
        value = renderDeclarationHover(ctx, symbol.classInfo.decl);
    } else if (symbol?.decl) {
        value = renderDeclarationHover(ctx, symbol.decl);
    } else if (type?.classInfo) {
        value = renderDeclarationHover(ctx, type.classInfo.decl);
    } else if (type?.typeName) {
        value = `\`\`\`vox\n${type.typeName}\n\`\`\``;
    }

    if (!value) return null;
    return {
        contents: { kind: MarkupKind.Markdown, value },
        range: toRange(file.index, token.start, token.end),
    };
}

function renderModuleHover(ctx: ResolverContext, module: ModuleInfo): string {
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
