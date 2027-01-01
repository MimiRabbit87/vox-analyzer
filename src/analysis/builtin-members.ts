/**
 * Methods exposed by the Vox 2.4.1 built-in containers. The runtime declares
 * these in `vox_runtime.h`; they are not Vox declarations in the source index,
 * so completion and semantic highlighting use this table directly.
 */
export type BuiltinContainer = "List" | "FinalList" | "Dict" | "FinalDict";

export interface BuiltinMethod {
    name: string;
    detail: string;
}

const LIST_METHODS: BuiltinMethod[] = [
    { name: "add", detail: "void add(T value)" },
    { name: "remove", detail: "void remove(int index) / void remove(T value)" },
    { name: "insert", detail: "void insert(int index, T value)" },
    { name: "clear", detail: "void clear()" },
    { name: "indexOf", detail: "int indexOf(T value)" },
    { name: "contains", detail: "bool contains(T value)" },
    { name: "slice", detail: "List<T> slice(int? start = null, int? end = null, int? step = null)" },
    { name: "size", detail: "int size()" },
    { name: "empty", detail: "bool empty()" },
    { name: "join", detail: "string join(string separator)" },
    { name: "toString", detail: "string toString()" },
];

const FINAL_LIST_METHODS: BuiltinMethod[] = [
    { name: "add", detail: "void add(T value)" },
    { name: "indexOf", detail: "int indexOf(T value)" },
    { name: "contains", detail: "bool contains(T value)" },
    { name: "slice", detail: "FinalList<T> slice(int? start = null, int? end = null, int? step = null)" },
    { name: "size", detail: "int size()" },
    { name: "empty", detail: "bool empty()" },
    { name: "join", detail: "string join(string separator)" },
    { name: "toString", detail: "string toString()" },
];

const DICT_METHODS: BuiltinMethod[] = [
    { name: "add", detail: "void add(K key, V value)" },
    { name: "remove", detail: "void remove(K key)" },
    { name: "clear", detail: "void clear()" },
    { name: "indexOf", detail: "int indexOf(K key)" },
    { name: "contains", detail: "bool contains(K key)" },
    { name: "get", detail: "V get(K key, V defaultValue)" },
    { name: "size", detail: "int size()" },
    { name: "empty", detail: "bool empty()" },
    { name: "keys", detail: "List<K> keys()" },
    { name: "values", detail: "List<V> values()" },
    { name: "toString", detail: "string toString()" },
];

const FINAL_DICT_METHODS: BuiltinMethod[] = [
    { name: "add", detail: "void add(K key, V value)" },
    { name: "contains", detail: "bool contains(K key)" },
    { name: "get", detail: "V get(K key, V defaultValue)" },
    { name: "size", detail: "int size()" },
    { name: "empty", detail: "bool empty()" },
    { name: "keys", detail: "List<K> keys()" },
    { name: "values", detail: "List<V> values()" },
    { name: "toString", detail: "string toString()" },
];

const BUILTIN_METHODS: Record<BuiltinContainer, BuiltinMethod[]> = {
    List: LIST_METHODS,
    FinalList: FINAL_LIST_METHODS,
    Dict: DICT_METHODS,
    FinalDict: FINAL_DICT_METHODS,
};

/** Built-in container family of a rendered type, including `T[]` -> `List`. */
export function builtinContainerName(typeName: string | undefined): BuiltinContainer | undefined {
    if (!typeName) return undefined;
    const cleaned = typeName.replace(/\?+$/, "");
    if (cleaned.endsWith("[]")) return "List";
    const base = cleaned.split("<")[0].trim();
    if (base === "List" || base === "FinalList" || base === "Dict" || base === "FinalDict") {
        return base;
    }
    return undefined;
}

export function builtinMethodsFor(typeName: string | undefined): BuiltinMethod[] {
    const container = builtinContainerName(typeName);
    return container ? BUILTIN_METHODS[container] : [];
}

export function isBuiltinMethod(typeName: string | undefined, name: string): boolean {
    return builtinMethodsFor(typeName).some((method) => method.name === name);
}

export function builtinMethodFor(
    typeName: string | undefined,
    name: string,
): BuiltinMethod | undefined {
    return builtinMethodsFor(typeName).find((method) => method.name === name);
}

/** Return type of a built-in method, taken from its first rendered prototype. */
export function builtinMethodReturnType(method: BuiltinMethod): string {
    const prototype = method.detail.split(" / ")[0].trim();
    const space = prototype.indexOf(" ");
    return space > 0 ? prototype.slice(0, space) : "";
}
