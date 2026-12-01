import { memo, useId } from "react";

import type { AvatarColors, ViberAppearance } from "../../apps/core/vibers/appearance";
import {
  avatarInk,
  Eye,
  MouthMark,
  type Eyes,
  type Mouth,
} from "../../apps/desktop/features/vibers/AvatarFeatures";
import { avatarShapes } from "../../apps/desktop/features/vibers/avatar-geometry";
import { ViberAvatar } from "../../apps/desktop/features/vibers/ViberAvatar";
import { mix } from "./motion";

export interface ViberLook {
  shape: ViberAppearance["shape"];
  colors: AvatarColors;
  eyes: Eyes;
}

interface Pose extends ViberLook {
  x: number;
  y: number;
  size: number;
  mouth?: Mouth;
  tilt?: number;
  squash?: number;
  /** Full hero lighting. */
  lit?: number;
  /** Strength of the single light that only catches part of the body. */
  rim?: number;
  /** Direction that light comes from, in degrees. */
  light?: number;
  face?: number;
  /** 1 draws the face as light, 0 as the app's ink. */
  glow?: number;
  open?: readonly [left: number, right: number];
  /** 0 merges both eyes into one point. */
  spread?: number;
  eyeWidth?: number;
  look?: readonly [x: number, y: number];
}

const Body = memo(ViberAvatar);

const features = (shape: ViberLook["shape"], ink: string, pose: Pose) => {
  const { eyes, mouth, farEye } = avatarShapes[shape];
  const [lookX, lookY] = pose.look ?? [0, 0];
  const [openLeft, openRight] = pose.open ?? [1, 1];
  const middle = (eyes[0][0] + eyes[1][0]) / 2;

  return (
    <>
      {eyes.map(([x, y], index) => (
        <g
          key={x}
          transform={`translate(${mix(middle, x, pose.spread ?? 1) + lookX} ${y + lookY}) scale(${
            (index ? -farEye : 1) * (pose.eyeWidth ?? 1)
          } ${Math.max(0.05, index ? openRight : openLeft)})`}
        >
          <Eye kind={pose.eyes} ink={ink} />
        </g>
      ))}
      {pose.mouth && (
        <g transform={`translate(${mouth[0] + lookX * 0.7} ${mouth[1] + lookY * 0.7})`}>
          <MouthMark kind={pose.mouth} ink={ink} />
        </g>
      )}
    </>
  );
};

/** The app's own avatar, taken apart so light, body and face can be animated separately. */
export const Viber = (pose: Pose) => {
  const { shape, colors, x, y, size, lit = 0, rim = 0, light = -120, face = 1, glow = 1 } = pose;
  const id = useId();
  const path = avatarShapes[shape].body;
  const angle = (light * Math.PI) / 180;
  const lightX = 100 + Math.cos(angle) * 100;
  const lightY = 100 + Math.sin(angle) * 100;
  const squash = pose.squash ?? 1;

  return (
    <svg
      className="viber"
      viewBox="0 0 200 200"
      style={{
        left: x - size / 2,
        top: y - size / 2,
        width: size,
        height: size,
        transform: `rotate(${pose.tilt ?? 0}deg) scale(${2 - squash}, ${squash})`,
      }}
    >
      <defs>
        <radialGradient
          id={`${id}-light`}
          gradientUnits="userSpaceOnUse"
          cx={lightX}
          cy={lightY}
          r="120"
        >
          <stop offset="0" stopColor="#fff" />
          <stop offset="0.45" stopColor="#fff" stopOpacity="0.5" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-mask`} maskUnits="userSpaceOnUse" x="-80" y="-80" width="360" height="360">
          <rect x="-80" y="-80" width="360" height="360" fill={`url(#${id}-light)`} />
        </mask>
        <clipPath id={`${id}-clip`}>
          <path d={path} />
        </clipPath>
        <filter
          id={`${id}-soft`}
          filterUnits="userSpaceOnUse"
          x="-80"
          y="-80"
          width="360"
          height="360"
        >
          <feGaussianBlur stdDeviation="6" />
        </filter>
      </defs>

      {rim > 0 && <path d={path} fill="#020203" />}
      {rim > 0 && (
        <g mask={`url(#${id}-mask)`} opacity={rim}>
          <g clipPath={`url(#${id}-clip)`} fill="none">
            <path d={path} fill={colors.shade} opacity="0.1" />
            <path
              d={path}
              stroke={colors.shade}
              strokeWidth="30"
              opacity="0.6"
              filter={`url(#${id}-soft)`}
            />
            <path d={path} stroke={colors.body} strokeWidth="2.2" />
          </g>
        </g>
      )}
      {lit > 0 && (
        <g className="viber-body" opacity={lit}>
          <Body variant="hero" shape={shape} colors={colors} />
        </g>
      )}

      {face > 0 && glow > 0 && (
        <g opacity={face * glow}>
          <g filter={`url(#${id}-soft)`} opacity="0.85">
            {features(shape, colors.shade ?? colors.body, pose)}
          </g>
          {features(shape, `color-mix(in oklab, ${colors.body} 55%, white)`, pose)}
        </g>
      )}
      {face > 0 && glow < 1 && (
        <g opacity={face * (1 - glow)}>{features(shape, avatarInk(colors), pose)}</g>
      )}
    </svg>
  );
};
