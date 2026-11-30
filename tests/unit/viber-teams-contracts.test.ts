import { describe, expect, it } from "vitest";

import { TeamSaveSchema, teamLogoMaxLength } from "../../apps/core/teams/contracts";
import { rpcLineMaxBytes } from "../../apps/core/rpc/validation";
import { testProfileIds } from "../helpers/viber-fixtures";

const team = (participant_ids: string[], logo: string | null = null) => ({
  id: "6f2a4c8e-1b3d-4e5f-8a7b-9c0d1e2f3a4b",
  name: "Team",
  description: "",
  participant_ids,
  logo,
});

describe("team contracts", () => {
  it("requires two to eight distinct members", () => {
    expect(
      TeamSaveSchema.safeParse(team([testProfileIds.implementer, testProfileIds.reviewer])).success,
    ).toBe(true);

    expect(TeamSaveSchema.safeParse(team([testProfileIds.implementer])).success).toBe(false);

    expect(
      TeamSaveSchema.safeParse(team(Array.from({ length: 9 }, () => crypto.randomUUID()))).success,
    ).toBe(false);

    expect(
      TeamSaveSchema.safeParse(team([testProfileIds.implementer, testProfileIds.implementer]))
        .success,
    ).toBe(false);
  });

  it("keeps the accepted logo inside the RPC transport budget", () => {
    expect(teamLogoMaxLength).toBeLessThan(rpcLineMaxBytes);
    expect(teamLogoMaxLength).toBeGreaterThan(1_000_000);

    expect(
      TeamSaveSchema.safeParse(team([testProfileIds.implementer, testProfileIds.reviewer], null))
        .success,
    ).toBe(true);

    expect(
      TeamSaveSchema.safeParse(
        team(
          [testProfileIds.implementer, testProfileIds.reviewer],
          `data:image/png;base64,${"A".repeat(teamLogoMaxLength)}`,
        ),
      ).success,
    ).toBe(false);
  });
});
