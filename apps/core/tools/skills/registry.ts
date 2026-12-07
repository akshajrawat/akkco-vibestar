import { z } from "zod";
import scheduling from "../../skills/scheduling/SKILL.md?raw";
import system from "../../prompts/system.md?raw";
import type { NativeTool } from "../transport";

export const systemInstructions = system.trim();

const skillRequest = z.strictObject({ name: z.literal("scheduling").optional() });

export const schedulingSkill = {
  name: "scheduling",
  description: "Set up, inspect, change, and remove reminders and recurring work.",
  instructions: scheduling,
};

export const skillTool: NativeTool = {
  name: "read_skill",
  description: `List built-in Vibestar skills or read one by name. Scheduling — ${schedulingSkill.description}`,
  input: skillRequest,
  run: (value) => {
    const { name } = skillRequest.parse(value);
    return name
      ? { name, instructions: schedulingSkill.instructions }
      : { skills: [{ name: schedulingSkill.name, description: schedulingSkill.description }] };
  },
};
