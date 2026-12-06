/*
 * Tree-sitter grammars are linked as WASI *reactor* modules: the host calls
 * `_initialize` once after instantiation. The C parser itself has no
 * constructors, so a no-op `_initialize` is enough to satisfy hosts that always
 * call it (Zed and web-tree-sitter both do for wasi-sdk builds).
 */
__attribute__((export_name("_initialize"))) void __vox_initialize(void) {
}
