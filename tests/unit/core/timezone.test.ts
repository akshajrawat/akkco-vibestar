import { access } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { systemTimezone } from "../../../apps/core/runtime/timezone";

it("resolves the legacy zone names Windows reports to ones this system can load", async () => {
  const resolved = await systemTimezone("Asia/Calcutta");

  expect(["Asia/Calcutta", "Asia/Kolkata"]).toContain(resolved);
  await expect(access(join("/usr/share/zoneinfo", resolved))).resolves.toBeUndefined();
  await expect(systemTimezone("Asia/Kolkata")).resolves.toBe("Asia/Kolkata");
});
