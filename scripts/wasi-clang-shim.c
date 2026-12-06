/*
 * Minimal `clang` shim used by Zed when it compiles tree-sitter grammars.
 *
 * Zed expects a wasi-sdk clang at
 *   %LOCALAPPDATA%\Zed\extensions\build\wasi-sdk\bin\clang.exe
 * and we do not want to download the 620 MB wasi-sdk just for that. The shim
 * forwards the invocation to `zig cc` with the wasi target injected and drops
 * `-Wl,--max-memory=...`, which zig's linker driver cannot parse.
 *
 * The released `vox.wasm` is prebuilt and newer than `parser.c`, so Zed skips
 * compilation entirely; this shim only matters when the grammar is changed.
 */
#include <windows.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#define MAX_CMD 32768

static void append(wchar_t *cmd, const wchar_t *text) {
    wcscat(cmd, text);
}

/* Quote an argument the way CommandLineToArgvW parses it. */
static void append_arg(wchar_t *cmd, const wchar_t *arg) {
    wcscat(cmd, L" \"");
    for (const wchar_t *p = arg; *p; p++) {
        size_t quotes = 0;
        while (*p == L'\\') {
            quotes++;
            p++;
        }
        if (*p == L'\0') {
            for (size_t i = 0; i < quotes * 2; i++) {
                wcscat(cmd, L"\\");
            }
            break;
        }
        if (*p == L'"') {
            for (size_t i = 0; i < quotes * 2 + 1; i++) {
                wcscat(cmd, L"\\");
            }
            wcscat(cmd, L"\"");
        } else {
            for (size_t i = 0; i < quotes; i++) {
                wcscat(cmd, L"\\");
            }
            size_t len = wcslen(cmd);
            cmd[len] = *p;
            cmd[len + 1] = L'\0';
        }
    }
    wcscat(cmd, L"\"");
}

int wmain(int argc, wchar_t **argv) {
    static wchar_t cmd[MAX_CMD];
    wchar_t exe[MAX_PATH];

    if (GetModuleFileNameW(NULL, exe, MAX_PATH) == 0) {
        fputs("clang shim: cannot resolve own path\n", stderr);
        return 1;
    }

    wchar_t *slash = wcsrchr(exe, L'\\');
    if (slash) {
        wcscpy(slash + 1, L"zig.exe");
    } else {
        wcscpy(exe, L"zig.exe");
    }

    wcscpy(cmd, L"\"");
    wcscat(cmd, exe);
    wcscat(cmd, L"\" cc -target wasm32-wasi -mexec-model=reactor");

    for (int i = 1; i < argc; i++) {
        if (wcsncmp(argv[i], L"-Wl,--max-memory", 16) == 0) {
            continue;
        }
        if (wcslen(cmd) + wcslen(argv[i]) * 2 + 32 >= MAX_CMD) {
            fputs("clang shim: command line too long\n", stderr);
            return 1;
        }
        append_arg(cmd, argv[i]);
    }

    STARTUPINFOW startup;
    PROCESS_INFORMATION process;
    ZeroMemory(&startup, sizeof(startup));
    startup.cb = sizeof(startup);
    ZeroMemory(&process, sizeof(process));

    if (!CreateProcessW(exe, cmd, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &process)) {
        fwprintf(stderr, L"clang shim: CreateProcessW failed (%lu)\n", GetLastError());
        return 1;
    }

    WaitForSingleObject(process.hProcess, INFINITE);

    DWORD code = 1;
    GetExitCodeProcess(process.hProcess, &code);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return (int)code;
}
