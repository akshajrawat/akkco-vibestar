import type { AvatarColors, ViberAppearance } from "../../../core/vibers/appearance";

export type Eyes = NonNullable<ViberAppearance["eyes"]>;
export type Mouth = NonNullable<ViberAppearance["mouth"]>;
export type Brows = NonNullable<ViberAppearance["brows"]>;

export const avatarInk = ({ body, features }: AvatarColors) => {
  const [red, green, blue] = [1, 3, 5].map((index) => parseInt(body.slice(index, index + 2), 16));
  const dark = red * 0.299 + green * 0.587 + blue * 0.114 < 70;
  return features ?? (dark ? "#f1efff" : "#12121f");
};

const round = { fill: "none", strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** One eye centred on the origin. Asymmetric styles are drawn for the left and mirrored. */
export const Eye = ({ kind, ink }: { kind: Eyes; ink: string }) => {
  switch (kind) {
    case "bars":
      return <rect x="-7.5" y="-17" width="15" height="34" rx="5.5" fill={ink} />;
    case "happy":
      return <path {...round} d="M-15 7C-11-13 11-13 15 7" stroke={ink} strokeWidth="8" />;
    case "sleepy":
      return (
        <g fill={ink}>
          <rect x="-18" y="-10" width="36" height="9" rx="4.5" />
          <path d="M-12-5H12C12 16-12 16-12-5Z" />
        </g>
      );
    case "round":
      return <rect x="-10.5" y="-17" width="21" height="34" rx="10.5" fill={ink} />;
    case "fierce":
      return (
        <path
          d="M-17-13C-20-11-19-7-15-5C-14 16 11 17 11 6L15 8C20 9 21 3 17 1Z"
          fill={ink}
          transform="translate(0 2)"
        />
      );
  }
};

export const MouthMark = ({
  kind,
  ink,
  tongue = "#ff7d9c",
}: {
  kind: Mouth;
  ink: string;
  tongue?: string;
}) => {
  switch (kind) {
    case "none":
      return null;
    case "smile":
      return <path {...round} d="M-11-4C-7 7 7 7 11-4" stroke={ink} strokeWidth="5.5" />;
    case "grin":
      return (
        <g>
          <path d="M-15-7H15C18 18-18 18-15-7Z" fill={ink} />
          <path d="M-8 8C-5 4 5 4 8 8C5 13-5 13-8 8Z" fill={tongue} />
        </g>
      );
    case "flat":
      return <path {...round} d="M-11 0H11" stroke={ink} strokeWidth="5.5" />;
    case "cat":
      return (
        <path {...round} d="M-15-4C-14 7-2 7 0-4C2 7 14 7 15-4" stroke={ink} strokeWidth="5.5" />
      );
    case "open":
      return <ellipse rx="6.5" ry="7.5" fill="none" stroke={ink} strokeWidth="5.5" />;
  }
};

/** Left brow relative to its eye. */
export const Brow = ({ kind, ink }: { kind: Brows; ink: string }) => {
  const paths: Record<Brows, string | undefined> = {
    none: undefined,
    determined: "M-12-23L10-13",
    raised: "M-11-25C-6-32 5-33 10-29",
    soft: "M-12-23C-7-26 4-29 10-30",
  };

  return paths[kind] ? <path {...round} d={paths[kind]} stroke={ink} strokeWidth="7" /> : null;
};

type GlyphProps =
  { part: "eyes"; value: Eyes } | { part: "mouth"; value: Mouth } | { part: "brows"; value: Brows };

const narrowEyes = ({ value }: GlyphProps) => value === "bars" || value === "round";

/** Flat feature mark for pickers and design-system specimens. */
export const AvatarGlyph = (props: GlyphProps) => (
  <svg className="avatar-glyph" viewBox="-44 -28 88 56" aria-hidden="true">
    {props.part === "mouth" ? (
      <g transform="scale(1.7)">
        <MouthMark kind={props.value} ink="currentColor" tongue="rgb(0 0 0 / 0.5)" />
      </g>
    ) : (
      [-1, 1].map((side) => (
        <g
          key={side}
          transform={`translate(${side * (narrowEyes(props) ? 13 : 22)} ${props.part === "brows" ? 22 : 0}) scale(${-side} 1)`}
        >
          {props.part === "eyes" ? (
            <Eye kind={props.value} ink="currentColor" />
          ) : (
            <Brow kind={props.value} ink="currentColor" />
          )}
        </g>
      ))
    )}
  </svg>
);
