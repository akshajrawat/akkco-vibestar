import type { ViberAppearance } from "../../../../core/vibers/appearance";
import { ViberAvatar } from "./ViberAvatar";

const logo = {
  shape: "star",
  mood: "playful",
  colors: { body: "#ffdab6", shade: "#ff8000" },
} satisfies Partial<ViberAppearance>;

export const VibestarLogo = (
  presentation: Pick<
    Parameters<typeof ViberAvatar>[0],
    "className" | "label" | "animated" | "variant"
  >,
) => <ViberAvatar {...logo} {...presentation} />;
