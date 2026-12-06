import { useId, type CSSProperties } from "react";

import {
  avatarExpression,
  avatarPalette,
  resolveAppearance,
  type ViberAppearance,
} from "../../../../core/vibers/appearance";
import type { AgentProfile } from "../../../../core/vibers/contracts";
import { AvatarAccessory } from "./AvatarAccessory";
import { avatarInk, Brow, Eye, MouthMark } from "./AvatarFeatures";
import { avatarShapes } from "./avatar-geometry";

interface Presentation {
  className?: string;
  label?: string;
  animated?: boolean;
  /** Icon uses gradients only. Hero adds soft volume, glow and a ground light. */
  variant?: "icon" | "hero";
}

export const ViberAvatar = ({
  shape = "blob",
  mood = "cheerful",
  eyes,
  mouth,
  brows,
  colors = avatarPalette.lilac,
  accessory = "none",
  className = "",
  label,
  animated = false,
  variant = "icon",
}: Partial<ViberAppearance> & Presentation) => {
  const id = useId();
  const geometry = avatarShapes[shape];
  const { body, shadow } = geometry;
  const expression = avatarExpression({ mood, eyes, mouth, brows });
  const ink = avatarInk(colors);
  const hero = variant === "hero";
  const ref = (name: string) => `url(#${id}-${name})`;

  const palette = {
    "--avatar-body": colors.body,
    "--avatar-light": "color-mix(in oklab, var(--avatar-body) 72%, white)",
    "--avatar-shade":
      colors.shade ?? "oklch(from var(--avatar-body) calc(l - 0.2) calc(c + 0.06) h)",
    "--avatar-glow": colors.glow ?? "var(--avatar-shade)",
    "--avatar-rim": colors.rim ?? "color-mix(in oklab, var(--avatar-body) 35%, white)",
  } as CSSProperties;

  const stop = (offset: string, color: string, opacity = 1) => (
    <stop offset={offset} style={{ stopColor: `var(--avatar-${color})` }} stopOpacity={opacity} />
  );

  const blur = (name: string, amount: number) => (
    <filter
      id={`${id}-${name}`}
      filterUnits="userSpaceOnUse"
      x="-80"
      y="-80"
      width="360"
      height="360"
    >
      <feGaussianBlur stdDeviation={amount} />
    </filter>
  );

  return (
    <svg
      className={`viber-avatar ${animated ? "viber-avatar-animated" : ""} ${className}`}
      viewBox="0 0 200 200"
      style={palette}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <defs>
        <linearGradient id={`${id}-base`} x1="0.5" y1="0" x2={0.5 + shadow * 0.15} y2="1">
          {stop("0", "light")}
          {stop("0.55", "body")}
          <stop
            offset="1"
            style={{
              stopColor: `color-mix(in oklab, var(--avatar-body) ${hero ? 90 : 45}%, var(--avatar-shade))`,
            }}
          />
        </linearGradient>
        <linearGradient
          id={`${id}-rim`}
          x1={shadow === -1 ? 0 : 1}
          y1="0.5"
          x2={shadow === -1 ? 1 : 0}
          y2="0.35"
        >
          {stop("0", "rim", shadow === -1 ? 0.95 : 0.3)}
          {stop("0.45", "rim", 0.35)}
          {stop("1", "rim", shadow === -1 ? 0.45 : 1)}
        </linearGradient>
        <clipPath id={`${id}-body`}>
          <path d={body} />
        </clipPath>
        {hero ? (
          <>
            <radialGradient id={`${id}-ground`}>
              {stop("0", "glow", 0.85)}
              {stop("0.45", "glow", 0.35)}
              {stop("1", "glow", 0)}
            </radialGradient>
            <linearGradient id={`${id}-fade`} x1="0" y1="0" x2="0" y2="1">
              {stop("0.15", "shade", 0.12)}
              {stop("0.85", "shade", 1)}
            </linearGradient>
            {blur("halo", 10)}
            {blur("volume", 10)}
            {blur("edge", 3)}
          </>
        ) : (
          <radialGradient
            id={`${id}-volume`}
            cx={0.5 - shadow * 0.14}
            cy="0.4"
            r="0.68"
            gradientTransform="translate(0 0.02)"
          >
            {stop("0.6", "shade", 0)}
            {stop("1", "shade", 0.7)}
          </radialGradient>
        )}
      </defs>

      {hero && (
        <>
          <ellipse cx="100" cy="191" rx="106" ry="7" fill={ref("ground")} />
          <path
            d={body}
            style={{ fill: "var(--avatar-glow)" }}
            opacity="0.55"
            filter={ref("halo")}
          />
        </>
      )}

      <path d={body} fill={ref("base")} />
      <g clipPath={ref("body")}>
        {geometry.facet && (
          <>
            <path d={body} style={{ fill: "var(--avatar-shade)" }} opacity="0.4" />
            <path d={geometry.facet} fill={ref("base")} filter={hero ? ref("edge") : undefined} />
          </>
        )}
        {hero ? (
          <>
            <path
              d={body}
              fill="none"
              stroke={ref("fade")}
              strokeWidth="30"
              opacity="0.68"
              transform={`translate(${shadow * -13} -13)`}
              filter={ref("volume")}
            />
            <path d={body} fill="none" stroke={ref("rim")} strokeWidth="9" filter={ref("edge")} />
          </>
        ) : (
          <path d={body} fill={ref("volume")} />
        )}
        <path d={body} fill="none" stroke={ref("rim")} strokeWidth={hero ? 2.5 : 5} />
      </g>

      {accessory !== "glasses" && (
        <AvatarAccessory kind={accessory} geometry={geometry} ink={ink} />
      )}
      {geometry.eyes.map(([x, y], index) => (
        <g key={x} transform={`translate(${x} ${y}) scale(${index ? -geometry.farEye : 1} 1)`}>
          <Eye kind={expression.eyes} ink={ink} />
          <Brow kind={expression.brows} ink={ink} />
        </g>
      ))}
      <g transform={`translate(${geometry.mouth.join(" ")})`}>
        <MouthMark kind={expression.mouth} ink={ink} />
      </g>
      {accessory === "glasses" && <AvatarAccessory kind="glasses" geometry={geometry} ink={ink} />}
    </svg>
  );
};

export const ViberProfileAvatar = ({
  profile,
  ...presentation
}: { profile: Pick<AgentProfile, "id" | "appearance"> } & Presentation) => (
  <ViberAvatar {...resolveAppearance(profile.appearance, profile.id)} {...presentation} />
);
