import { z } from "zod";

export const idInput = z.object({ id: z.string().uuid() });

/** Largest accepted JSON-RPC line, including the team logo payload but not its newline. */
export const rpcLineMaxBytes = 2 * 1024 * 1024;
