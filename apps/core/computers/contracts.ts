import { z } from "zod";

export const sharedFilesMount = "/mnt/vibestar-shared";
export const sharedServicesMount = "/mnt/vibestar-computer/http.sock";
export const sharedCommandUrl = "http://computer/exec";

export const DesktopSize = { width: 1280, height: 800 } as const;

export const ComputerActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["start", "stop", "restart"]) }).strict(),
  z.object({ action: z.literal("reset"), confirmed: z.literal(true) }).strict(),
]);

export interface DesktopSession {
  url: string;
  password: string;
}

export const computerSetupSteps = ["docker", "image", "desktop", "verify"] as const;
export type ComputerSetupStep = (typeof computerSetupSteps)[number];

export interface ComputerStatus {
  status: "starting" | "ready" | "stopped" | "error";
  error: string | null;
  progress?: string;
  setup_step?: ComputerSetupStep;
  docker: { ready: boolean; detail: string } | null;
  has_data: boolean;
  reset_pending?: boolean;
}

type Empty = Record<string, never>;

export interface ComputerRpc {
  "computer.status": { input: Empty; output: ComputerStatus };
  "computer.control": { input: z.input<typeof ComputerActionSchema>; output: ComputerStatus };
  "computer.desktop.connect": {
    input: { controller_id: string };
    output: DesktopSession;
  };
  "computer.desktop.release": { input: { controller_id: string }; output: null };
}

export interface UserAction {
  id: string;
  hostname: string;
  created_at: string;
  initiating_hostname?: string;
}
