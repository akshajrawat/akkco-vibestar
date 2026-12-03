import { z } from "zod";

import {
  DelegateInput,
  DelegationIdsInput,
  type DelegationOrigin,
} from "../../delegations/contracts";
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
      "Only delegate when the user asks you to involve another Viber. Sends that Viber one bounded, self-contained task as a message in its own chat and returns its delegation ID without waiting. It works in your checkout, including uncommitted changes, with its own permissions and conversation, and sees only the task and the context you pass. It starts once your current turn has ended and that Viber is free. Call wait_for_vibers to suspend until it finishes, or delegation_status to check on it. Another Viber is never chosen automatically.",
    input: DelegateInput,
    run: (input, signal) => delegations.delegate(origin, input, signal),
  },
  {
    name: "delegation_status",
    description:
      "Return the status, reply and error of delegations this chat requested. A queued or running status means the outcome is not known yet.",
    input: DelegationIdsInput,
    run: (input) => ({ delegations: delegations.status(origin, input) }),
  },
  {
    name: "wait_for_vibers",
    description:
      "Suspend this chat until the given delegations finish. If they already finished, their results are returned now. Otherwise end your turn right away: Vibestar starts your next turn in this chat with their results, without you holding an execution slot meanwhile.",
    input: DelegationIdsInput,
    run: (input) => delegations.wait(origin, input),
  },
];
