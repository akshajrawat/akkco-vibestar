---
name: scheduling
description: Set up, inspect, change, and remove reminders and recurring work.
---

Understand the requested activity and use the conversation to resolve references. Call trigger_info to discover current schedules before editing, pausing, resuming, or deleting. Pass exact IDs for specific schedules, a list of IDs for requests such as “both”, and "all" when the user clearly wants every schedule affected.

For a reminder, save the text and cadence directly. For scheduled work, investigate the target with the available computer or integration tools, and verify that you can perform a representative check. If access requires sign-in, open the page on Shared Computer and call request_user_action. When the user resumes, verify access before creating or confirming the schedule.

Use the user's timezone when available. Consult trigger_info for the engine clock, local timezone and interval floor. If frequency is unspecified, choose an interval proportionate to the urgency and cost of the check. Save self-contained instructions with concrete targets, authorized browser origins, the evidence to check and the exact notification conditions. Background browser work can navigate and read pages on those origins. It has no guest terminal or form submission access.

For monitoring, examine the initial state and mention anything that already requires the user's attention. Save stable observation keys and values through initial_result. Use explicit empty values for confirmed absence and null for anything you could not verify. Keep timestamps and incidental text out of fact values. Enable changes_only and write a brief notice for meaningful changes only.

Use trigger or delete_trigger to perform the operation. Report the actual result. Include the cadence, timezone and first run for newly created schedules.
