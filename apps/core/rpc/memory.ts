import { z } from "zod";

import { AdeError } from "../domain";
import { memoryDocumentLimit } from "../vibers/memory/documents";
import type { RpcServices } from "./services";

export const memoryMethods = [
  "viber.memory.get",
  "viber.memory.update",
  "viber.memory.sync",
  "viber.memory.status",
] as const;

const profileInput = z.strictObject({ profile_id: z.string().uuid() });

export const callMemory = async (
  { engine }: Pick<RpcServices, "engine">,
  method: string,
  raw: unknown,
) => {
  const documents = engine.memory.documents;
  switch (method) {
    case "viber.memory.get": {
      const { profile_id } = profileInput.parse(raw);
      const { scanned_through: _scannedThrough, ...document } = documents.get(profile_id);
      return document;
    }

    case "viber.memory.update": {
      const input = profileInput
        .extend({
          content: z.string().max(memoryDocumentLimit),
          revision: z.number().int().nonnegative(),
        })
        .parse(raw);

      engine.assertAvailable();

      const { scanned_through: _scannedThrough, ...document } = documents.update(
        input.profile_id,
        input.content,
        input.revision,
      );

      engine.changed();
      return document;
    }

    case "viber.memory.sync":
      z.strictObject({}).parse(raw);
      return engine.memory.sync();

    case "viber.memory.status":
      z.strictObject({}).parse(raw);
      return engine.memory.status();

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
