# Viber memory

**Settings → General → Viber Workspaces → Enable Memory** controls automatic saving. During a chat, the primary model can suggest a short, durable fact and point to its supporting sentence. Vibestar validates the evidence and scope. When you explicitly request a save or correction, the tool returns the outcome before the Viber replies. Automatic suggestions are processed after the reply. Expand the activity below the reply to see the outcome.

Viber-wide facts follow the same Viber between repositories. To save repository facts, choose a connected repository in **Chat workspace** before sending that Viber’s first message. Repository facts are available only in that Viber’s matching repository. Close matches can be sent to a fresh, isolated turn on an economical model from the current provider. If that comparison is unavailable, distinct wording is kept as a separate fact.

Install `nomic-embed-text` in Ollama on the machine running the Vibestar core. On Windows, use the selected WSL distribution. Vibestar connects to `127.0.0.1:11434` and checks that Ollama cloud features are disabled. When embeddings are unavailable, Vibestar searches memories by keyword. It sends up to three close same-scope matches to Codex GPT-6 Luna at Low effort for comparison when that model is available. [Ollama local setup](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

Vibers can call `get_context` to search memory by meaning, search saved messages with keywords and quoted phrases, or read an exact message and its neighbors. `/clear` resets the provider conversation while preserving both stores.
