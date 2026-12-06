import { Location } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { findClass, resolveAt, resolverFor } from "../analysis/resolve";
import { toRange } from "../analysis/diagnostics";

/**
 * `textDocument/typeDefinition`: jump from a value to the type it is declared
 * with. `Player p` goes to `class Player`, `p.hp` goes to the field's type, a
 * call goes to the return type.
 */
export function typeDefinitionAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): Location | null {
    const ctx = resolverFor(project, file);
    const { symbol } = resolveAt(ctx, offset);
    if (!symbol) return null;

    // The cursor is already on a class/enum: its own declaration is the answer.
    const decl = symbol.decl ?? symbol.classInfo?.decl;
    if (!decl) return null;

    const typeName = decl.kind === "function" || decl.kind === "constructor"
        ? decl.returnType
        : decl.typeName;
    if (!typeName) return null;

    const className = typeName.replace(/\?+$/, "");
    const classInfo = findClass(ctx, className);
    if (classInfo) {
        return locationOf(project, classInfo.decl);
    }
    const enumInfo = ctx.file.enums.get(className);
    if (enumInfo) {
        return locationOf(project, enumInfo.decl);
    }
    for (const module of ctx.imports.aliasModules.values()) {
        const remote = module.file?.enums.get(className);
        if (remote) return locationOf(project, remote.decl);
    }
    for (const module of ctx.imports.flatModules) {
        const remote = module.file?.enums.get(className);
        if (remote) return locationOf(project, remote.decl);
    }
    return null;
}

function locationOf(
    project: ProjectIndex,
    decl: { filePath: string; uri: string; nameStart: number; nameEnd: number },
): Location | null {
    const target = project.getFile(decl.filePath);
    if (!target) return null;
    return {
        uri: decl.uri,
        range: toRange(target.index, decl.nameStart, decl.nameEnd),
    };
}
