import { z } from "zod";

import { DelegateInput, type DelegationOrigin } from "../../delegations/contracts";
import type { ViberDelegations } from "../../delegations/execution";
import type { NativeTool } from "../transport";

export const delegationTools = (
  delegations: ViberDelegations,
  origin: DelegationOrigin,
): NativeTool[] => [
  {
    name: "list_vibers",
    description:
      "List the other Vibers this Viber can delegate to, with their stable ID, name, user-written description and availability.",
    input: z.strictObject({}),
    run: () => ({ vibers: delegations.roster(origin.profileId) }),
  },
  {
    name: "delegate_to_viber",
    description:
      "Only when the user asks you to involve another Viber: give that Viber one bounded, self-contained task and wait for its result. It works in its own workspace with its own permissions, and sees only the task, the context you pass and the files you list. A busy, failed or cancelled delegation is reported back; another Viber is never chosen automatically.",
    input: DelegateInput,
    run: (input, signal) => delegations.delegate(origin, input, signal),
  },
];
