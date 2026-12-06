# Test fixtures

`Lib/Code` is a **read-only snapshot of the Vox 2.1.0 standard library**: the 32 `.v` files
only, copied from `D:\VoxCompiler_2.1.0\Lib\Code`.

Why it is here:

- the test suite checks the *whole* standard library parses and produces zero diagnostics, which
  is the strongest regression test the project has;
- vendoring the `.v` files (about 640 KB) means CI and contributors without a Vox install still
  run the full suite instead of silently skipping it;
- the directory is named `Lib/Code` on purpose: the indexer derives module ids from the base
  name of the stdlib root, so `Code.math` only resolves when the folder is called `Code`.

Use a real compiler install instead with:

```powershell
$env:VOX_STDLIB = "D:\VoxCompiler_2.1.0\Lib\Code"
```

Resolution order is `VOX_STDLIB`, then this snapshot, then the default Windows install path
(see `src/test/paths.ts`).

Refresh the snapshot when targeting a new compiler version:

```powershell
Copy-Item "D:\VoxCompiler_2.1.0\Lib\Code\*.v" test\fixtures\Lib\Code\ -Recurse -Force
```

The files are MIT licensed, Copyright (c) 2026 WatermelonJuiceCode — see `Lib/Code/LICENSE`.
