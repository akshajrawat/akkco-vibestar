import { z } from "zod";
import { AdeError } from "../domain";
import { ComputerActionSchema } from "../computers/contracts";
import type { RpcServices } from "./services";

export const computerMethods = [
  "computer.status",
  "computer.control",
  "computer.desktop.connect",
  "computer.desktop.takeover",
  "computer.desktop.release",
] as const;

const controller = z.object({ controller_id: z.string().uuid() }).strict();
const takeover = controller.extend({ active: z.boolean() }).strict();
const empty = z.object({}).strict();

export const callComputers = async (
  { engine }: Pick<RpcServices, "engine">,
  method: string,
  raw: unknown,
) => {
  const computers = engine.computers;
  switch (method) {
    case "computer.status":
      empty.parse(raw);
      return computers.status();
    case "computer.control":
      return computers.control(ComputerActionSchema.parse(raw).action);
    case "computer.desktop.connect":
      engine.assertAvailable();
      return computers.desktop.connect(controller.parse(raw).controller_id);
    case "computer.desktop.takeover": {
      const { controller_id, active } = takeover.parse(raw);
      engine.assertAvailable();
      await computers.desktop.takeoverSession(controller_id, active);
      return null;
    }

    case "computer.desktop.release":
      await computers.desktop.close(controller.parse(raw).controller_id);
      return null;
    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
