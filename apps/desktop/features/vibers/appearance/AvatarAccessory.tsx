import type { ViberAppearance } from "../../../../core/vibers/appearance";
import type { avatarShapes } from "./avatar-geometry";

export const AvatarAccessory = ({
  kind,
  geometry,
  ink,
}: {
  kind: ViberAppearance["accessory"];
  geometry: (typeof avatarShapes)[ViberAppearance["shape"]];
  ink: string;
}) => {
  const [x, y, tilt] = geometry.crown;
  const [[leftX, eyeY], [rightX]] = geometry.eyes;
  const head = `translate(${x} ${y}) rotate(${tilt})`;

  switch (kind) {
    case "none":
      return null;
    case "crown":
      return (
        <g transform={head} strokeLinejoin="round">
          <path
            d="M-25 6L-30-22L-14-9L0-30L14-9L30-22L25 6C12 11-12 11-25 6Z"
            fill="#ffd76a"
            stroke="#ffd76a"
            strokeWidth="6"
          />
          <path d="M-25 6C-12 11 12 11 25 6L26-2C12 3-12 3-26-2Z" fill="#f0a530" />
        </g>
      );
    case "halo":
      return (
        <ellipse
          transform={head}
          cy="-14"
          rx="32"
          ry="9"
          fill="none"
          stroke="#ffe9a8"
          strokeWidth="7"
        />
      );
    case "sprout":
      return (
        <g transform={head}>
          <path
            d="M0 4C0-8-1-12 0-20"
            fill="none"
            stroke="#3ea878"
            strokeWidth="6"
            strokeLinecap="round"
          />
          <path d="M0-16C-4-34-22-36-30-32C-28-20-16-11 0-16Z" fill="#7be0ac" />
          <path d="M0-18C3-34 19-38 28-35C27-23 15-13 0-18Z" fill="#55c791" />
        </g>
      );
    case "bow":
      return (
        <g transform={head} strokeLinejoin="round" stroke="#ff8fb8" strokeWidth="6">
          <path d="M0 0C-10-18-28-20-30-14V14C-28 20-10 16 0 0Z" fill="#ff8fb8" />
          <path d="M0 0C10-18 28-20 30-14V14C28 20 10 16 0 0Z" fill="#ff8fb8" />
          <circle r="7" fill="#e85f94" stroke="none" />
        </g>
      );
    case "glasses":
      return (
        <g fill="rgb(255 255 255 / 0.2)" stroke={ink} strokeWidth="5">
          <rect x={leftX - 24} y={eyeY - 24} width="48" height="48" rx="20" />
          <rect x={rightX - 24} y={eyeY - 24} width="48" height="48" rx="20" />
          <path d={`M${leftX + 24} ${eyeY - 4}H${rightX - 24}`} fill="none" />
        </g>
      );
  }
};
