# Test fixtures

`Lib/Code` is a **read-only snapshot of the Vox 2.4.1 standard library**: the 36 `.v` files
only, copied from `third_party/Lib/Code` in `I:\cpp_code\VoxLanguageCompiler`.

Why it is here:

- the test suite checks the *whole* standard library parses and produces zero diagnostics, which
  is the strongest regression test the project has;
- vendoring the `.v` files (about 720 KB) means CI and contributors without a Vox install still
  run the full suite instead of silently skipping it;
- the directory is named `Lib/Code` on purpose: the indexer derives module ids from the base
  name of the stdlib root, so `Code.math` only resolves when the folder is called `Code`.

Use a real compiler install instead with:

```powershell
$env:VOX_STDLIB = "I:\cpp_code\VoxLanguageCompiler\third_party\Lib\Code"
```

Resolution order is `VOX_STDLIB`, then this snapshot, then the default Windows install path
(see `src/test/paths.ts`).

Refresh the snapshot when targeting a new compiler version:

```powershell
Copy-Item "I:\cpp_code\VoxLanguageCompiler\third_party\Lib\Code\*" test\fixtures\Lib\Code\ -Recurse -Force
```

The files are MIT licensed, Copyright (c) 2026 WatermelonJuiceCode — see `Lib/Code/LICENSE`.
