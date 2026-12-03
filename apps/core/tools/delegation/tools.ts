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
      "Only delegate when the user asks you to involve another Viber. Sends that Viber one bounded, self-contained task as a message in its own chat and waits for its reply. It works in your checkout, including uncommitted changes, with its own permissions and conversation, and sees only the task and the context you pass. If it is busy, the message is queued and sent when it is free. A queued or running status means the outcome is not known yet; any reply appears in that Viber's own chat. Another Viber is never chosen automatically.",
    input: DelegateInput,
    run: (input, signal) => delegations.delegate(origin, input, signal),
  },
];
