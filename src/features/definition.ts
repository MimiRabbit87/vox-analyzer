import { Location } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { resolverFor, resolveAt } from "../analysis/resolve";
import { toRange } from "../analysis/diagnostics";
import { URI } from "vscode-uri";

export function definitionAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): Location | Location[] | null {
    const ctx = resolverFor(project, file);
    const { symbol } = resolveAt(ctx, offset);
    if (!symbol) return null;

    if (symbol.kind === "module" && symbol.module) {
        const target = project.getFile(symbol.module.path);
        if (!target) return null;
        // Jump to the module's first declaration, or the top of the file.
        return {
            uri: URI.file(symbol.module.path).toString(),
            range: toRange(target.index, 0, 1),
        };
    }

    const decl = symbol.decl ?? symbol.classInfo?.decl;
    if (!decl) return null;
    const target = project.getFile(decl.filePath);
    if (!target) return null;
    return {
        uri: decl.uri,
        range: toRange(target.index, decl.nameStart, decl.nameEnd),
    };
}
