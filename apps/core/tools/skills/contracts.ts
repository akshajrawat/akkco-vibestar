import type { ProviderId } from "../../domain";

export interface ChatSkill {
  id: string;
  name: string;
  description: string;
  provider: ProviderId | "vibestar";
  scope: "personal" | "workspace" | "built-in";
}

export const chatSkillId = /^(?:[a-z0-9][a-z0-9_-]{0,63}:){1,2}[a-z0-9][a-z0-9_-]{0,63}$/;
