# Viber Memory

Use **Settings → General → Viber Workspaces → Enable Memory** to control automatic learning from chats. Vibestar checks model suggestions against what you said and saves accepted facts locally. Codex can suggest facts through its `save_memory` action when supported. Antigravity and Codex turns without a native suggestion can use a local Ollama model. Saved facts stay local.

Run Ollama in the environment that runs the Vibestar core. On Windows this is the selected WSL distribution. Install `qwen2.5:1.5b` for local suggestions. Disable Ollama cloud features and restart Ollama. If you previously set a custom model, Vibestar uses that model. Vibestar verifies local-only mode and connects on `127.0.0.1:11434`. It skips the memory operation when Ollama is unavailable or exceeds its deadline. [Ollama local setup](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

Conflicting facts are marked for review until the Viber learns an explicit correction in chat. `/clear` resets conversation context and keeps saved memory. Provider threads that received recalled facts in earlier releases keep their replies out of diagnostics and conversation handoffs.
