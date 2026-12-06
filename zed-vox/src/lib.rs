use zed_extension_api::{self as zed, Command, LanguageServerId, Result, Worktree};

/// Where the bundled release lives on this machine. The extension is a local
/// dev extension, so a fallback path keeps the first run zero-config.
const DEFAULT_SERVER_JS: &str =
    "D:\\vox_projects\\vox_analyzer\\release\\vox-analyzer\\vox-lsp.js";

struct VoxExtension {
    cached_command: Option<Command>,
}

impl zed::Extension for VoxExtension {
    fn new() -> Self {
        Self {
            cached_command: None,
        }
    }

    fn language_server_command(
        &mut self,
        _language_server_id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Command> {
        if let Some(command) = &self.cached_command {
            return Ok(command.clone());
        }

        // `vox-lsp` is a Node script: run it with node instead of spawning the
        // `.cmd` shim (which Zed cannot execute directly on Windows).
        let node = worktree
            .which("node")
            .unwrap_or_else(|| "node".to_string());

        let script = worktree
            .shell_env()
            .into_iter()
            .find(|(key, _)| key == "VOX_LSP_JS")
            .map(|(_, value)| value)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_SERVER_JS.to_string());

        let command = Command {
            command: node,
            args: vec![script, "--stdio".to_string()],
            env: Default::default(),
        };
        self.cached_command = Some(command.clone());
        Ok(command)
    }
}

zed::register_extension!(VoxExtension);
