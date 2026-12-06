import { describe, expect, it } from "vitest";

import { TeamSaveSchema, teamLogoMaxLength } from "../../../apps/core/teams/contracts";
import { teamAssignments, teamHandles } from "../../../apps/core/teams/context";
import { rpcLineMaxBytes } from "../../../apps/core/rpc/validation";
import { testProfileIds } from "../../helpers/viber-fixtures";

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

  it("requires the Chief of Staff to be a member", () => {
    const members = [testProfileIds.implementer, testProfileIds.reviewer];

    const accepts = (chief_id: string | null) =>
      TeamSaveSchema.safeParse({ ...team(members), chief_id }).success;

    expect(accepts(null)).toBe(true);
    expect(accepts(testProfileIds.reviewer)).toBe(true);
    expect(accepts(testProfileIds.planner)).toBe(false);
  });

  it("assigns only lines that open with an exact member handle", () => {
    const roster = teamHandles([
      { id: "ann", name: "Ann", description: "" },
      { id: "lee", name: "Ann Lee", description: "" },
      { id: "twin", name: "Ann", description: "" },
    ]);

    const content = [
      "I asked @Ann already.",
      "@Ann Lee review it",
      "- **@Ann #2** test it",
      "@Annabel ignore",
      "```",
      "@Ann in code",
      "```",
    ].join("\n");

    const found = teamAssignments(content, roster);

    expect(
      found.map(({ profile_id, start, end }) => [profile_id, content.slice(start, end)]),
    ).toEqual([
      ["lee", "@Ann Lee"],
      ["twin", "@Ann #2"],
    ]);
  });

  it("keeps the accepted logo inside the RPC transport budget", () => {
    const prefix = "data:image/png;base64,";

    const accepted = TeamSaveSchema.parse(
      team(
        [testProfileIds.implementer, testProfileIds.reviewer],
        `${prefix}${"A".repeat(teamLogoMaxLength - prefix.length)}`,
      ),
    );

    expect(
      Buffer.byteLength(
        JSON.stringify({ id: crypto.randomUUID(), method: "viber.team.save", params: accepted }),
      ),
    ).toBeLessThanOrEqual(rpcLineMaxBytes);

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
