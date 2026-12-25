import { dirname } from "node:path";

import { nativeToolTokenFile, nativeToolTokenHeader } from "../../apps/core/tools/transport";
import type { NativeToolAttachment } from "../../apps/core/execution/providers/contracts";

/** Source for a fake provider's child process: request headers carrying the turn's tool token. */
export const nativeToolHeaders = (server: NativeToolAttachment["server"] | undefined) =>
  `{ ${JSON.stringify(nativeToolTokenHeader)}: require("node:fs").readFileSync(${JSON.stringify(
    nativeToolTokenFile(dirname(server?.args[0] ?? "")),
  )}, "utf8") }`;
