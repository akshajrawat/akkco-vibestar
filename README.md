# Akkco Vibestar

Vibestar is a desktop app for building a team of AI assistants you can return to. Each assistant, called a **Viber**, has its own workspace and an ongoing conversation. Give it a job, come back with a follow-up, or switch AI providers without starting the conversation over.

The goal is to make everyday work easier to delegate, from one-off tasks to recurring work.

## What you can do today

- **Create Vibers for different jobs.** Give each one a name and a workspace. Connect a repository when the job needs one.
- **Use your existing AI subscriptions.** Connect Codex, Claude Code, Google Antigravity, or OpenCode. Choose a model in chat and carry conversation context over when you switch providers.
- **Work with a Team.** Mention multiple Vibers in one chat and follow their replies together.
- **Share a desktop and schedule work.** Open the Shared Computer to work alongside Vibers. Set reminders or ask a supported provider to run a recurring task in local time.
- **Let a Viber remember useful details.** Each Viber keeps an editable memory document, updated from your chats on a schedule you choose. Memory is optional and stored locally.

## Run locally

Vibestar runs on Linux or Windows with WSL2. You’ll need Node.js 22.12 or later, npm 10 or later, and credentials for one provider to chat. See the [local setup guide](docs/development.md) for system dependencies and Windows setup.

```bash
git clone https://github.com/akshajrawat/akkco-vibestar.git
cd akkco-vibestar
npm ci
npm run dev
```

Once the app opens, create a Viber with **+**, choose a provider and model in chat, and give it a job.

[Architecture](ARCHITECTURE.md) · [Feature map](FEATUREMAP.md) · [Viber memory](docs/viber-memory.md) · [Security](docs/security.md) · [Testing](docs/testing.md)

[MIT License](LICENSE) · [Third-party notices](docs/third-party-notices.md)
