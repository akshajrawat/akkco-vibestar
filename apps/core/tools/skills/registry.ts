import { z } from "zod";
import scheduling from "../../skills/scheduling/SKILL.md?raw";
import system from "../../prompts/system.md?raw";
import type { NativeTool } from "../transport";

export const systemInstructions = system.trim();

export const skillTool: NativeTool = {
  name: "read_skill",
  description:
    "List built-in Vibestar skills or read one by name. Scheduling — Set up, inspect, change, and remove reminders and recurring work.",
  input: z.strictObject({ name: z.literal("scheduling").optional() }),
  run: (value) =>
    z.object({ name: z.string().optional() }).parse(value).name
      ? { name: "scheduling", instructions: scheduling }
      : {
          skills: [
            {
              name: "scheduling",
              description: "Set up, inspect, change, and remove reminders and recurring work.",
            },
          ],
        },
};
