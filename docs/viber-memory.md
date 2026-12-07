# Viber memory

Each Viber has one memory document: short Markdown notes about you and your work, written from your chats with that Viber. Vibestar adds the document to that Viber's own chat turns as background. The message you send wins when they conflict.

**Settings → General → Memory** controls it:

- **Enable memory** turns memory updates and their use in chats on or off. Turning it off keeps the documents.
- **Memory model** picks the model that writes the documents. **Automatic** uses the most economical model of your connected Codex, Antigravity or Claude Code providers. OpenCode cannot run the isolated turns memory needs. A chosen model is never swapped for another; if it is unavailable, the update fails and reports why.
- **Update memory** sets the interval: every 12 hours, every day, every 2 to 6 days, every week, or manual only.

A memory update reads the new messages of every Viber you chatted with since its last update, oldest first, and asks the memory model for the complete updated document. It follows this policy: save only durable facts that will improve future work, or facts you ask it to remember; skip temporary progress, one-off instructions, guesses and sensitive details; label repository-specific facts with the repository name. Messages other Vibers sent, Team chats, `/` commands and attached context are left out. A long backlog is processed in bounded batches over several updates.

An update that comes due while Vibestar is closed runs the next time it opens. For example, after an update at 08:00 on a daily interval, opening Vibestar 20 hours later does nothing; opening it 40 hours later runs the update at once, and the next one is due a day after that. If every Viber's update fails, Vibestar retries after an hour.

**Sync memory** at the bottom of the left sidebar runs an update now. It also consolidates every existing document: it removes duplicates, merges overlapping facts, and drops stale or contradicted ones. The button spins while an update runs and shows a red dot when the last one failed; hover it for the error.

Open a Viber's memory from the context ring in the title bar, under **Memory**. Edits are saved with a revision check, so an update never overwrites a change you saved while it ran; those messages are picked up on the next update. Documents are limited to 16 KB.

Memory updates send your chat text to the memory model's provider. Facts saved by earlier Vibestar versions were converted into each Viber's document on upgrade, after a backup of the database next to it (`.before-memory-documents`).
