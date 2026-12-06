import type { CSSProperties } from "react";

import { appearanceAccent } from "../../../../core/vibers/appearance";
import type { AgentProfile } from "../../../../core/vibers/contracts";

const messageTextColor = (color: string) => {
  const [red, green, blue] = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(color.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });

  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance > 0.179 ? "#000" : "#fff";
};

/** Message bubble colors in a Viber's accent, with readable text on top. */
export const viberMessageStyle = (profile: Pick<AgentProfile, "appearance">) => {
  const color = appearanceAccent(profile.appearance);
  return {
    "--viber-message-bg": color,
    "--viber-message-ink": messageTextColor(color),
  } as CSSProperties;
};
