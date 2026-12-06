import { Grip, Layers, Sparkles, Zap } from "lucide-react";

import {
  avatarPalette,
  ViberAppearanceSchema,
  type ViberAppearance,
} from "../../../../core/vibers/appearance";
import { AvatarGlyph } from "./AvatarFeatures";
import { avatarShapes } from "./avatar-geometry";
import { ViberAvatar } from "./ViberAvatar";

const { lilac, periwinkle, violet, ember } = avatarPalette;
const fields = ViberAppearanceSchema.shape;

const traits = [
  ["Minimal", Zap],
  ["Consistent", Layers],
  ["Expressive", Sparkles],
  ["Customizable", Grip],
] as const;

const family: (Partial<ViberAppearance> & { label: string })[] = [
  { label: "Joyful blob", shape: "blob", mood: "joyful", mouth: "none", colors: lilac },
  { label: "Calm square", shape: "square", mood: "calm", colors: periwinkle },
  { label: "Calm cloud", shape: "cloud", mood: "calm", colors: { ...lilac, rim: undefined } },
  { label: "Calm cat", shape: "cat", mood: "calm", colors: { ...lilac, rim: undefined } },
  { label: "Determined flame", shape: "flame", mood: "determined", colors: ember },
  { label: "Calm star", shape: "star", mood: "calm", colors: violet },
];

const Sparks = ({ side }: { side: "left" | "right" }) => (
  <svg className={`avatar-showcase-sparks ${side}`} viewBox="0 0 70 66" aria-hidden="true">
    <path d="M47 10L57 34" />
    <path d="M10 42L36 54" />
  </svg>
);

export const AvatarShowcase = () => (
  <div className="avatar-showcase" tabIndex={0} role="region" aria-label="Viber avatar showcase">
    <div className="avatar-showcase-content">
      <div className="avatar-showcase-hero">
        <div className="avatar-showcase-mascot">
          <Sparks side="left" />
          <ViberAvatar variant="hero" colors={lilac} label="Cheerful lilac blob mascot" />
        </div>
        <div className="avatar-showcase-title">
          <p className="avatar-showcase-brand">
            <svg viewBox="0 0 44 44" aria-hidden="true">
              <path d="M22 0C24 15 29 20 44 22C29 24 24 29 22 44C20 29 15 24 0 22C15 20 20 15 22 0Z" />
            </svg>
            AKKCO
          </p>
          <h1>
            Vibe<span>star</span>
          </h1>
          <p className="avatar-showcase-subtitle">Viber avatar system</p>
        </div>
        <div className="avatar-showcase-mascot">
          <Sparks side="right" />
          <ViberAvatar
            variant="hero"
            shape="flame"
            mood="determined"
            colors={ember}
            label="Determined ember flame mascot"
          />
        </div>
        <ul className="avatar-showcase-traits">
          {traits.map(([label, Icon]) => (
            <li key={label}>
              <Icon aria-hidden="true" />
              {label}
            </li>
          ))}
        </ul>
      </div>

      <section className="avatar-showcase-family" aria-label="Mascot family">
        {family.map((mascot) => (
          <ViberAvatar key={mascot.label} variant="hero" {...mascot} />
        ))}
      </section>

      <h2>
        <span>Design system</span>
      </h2>
      <div className="avatar-showcase-system">
        <section aria-label="Shapes">
          <h3>Shapes</h3>
          <ul>
            {fields.shape.options.map((shape) => (
              <li key={shape} title={shape} aria-label={shape}>
                <svg className="avatar-glyph" viewBox="0 0 200 200" aria-hidden="true">
                  <path d={avatarShapes[shape].body} fill="currentColor" />
                </svg>
              </li>
            ))}
          </ul>
        </section>
        <section aria-label="Eyes">
          <h3>Eyes</h3>
          <ul>
            {fields.eyes.unwrap().options.map((eyes) => (
              <li key={eyes} title={eyes} aria-label={eyes}>
                <AvatarGlyph part="eyes" value={eyes} />
              </li>
            ))}
          </ul>
        </section>
        <section aria-label="Mouths">
          <h3>Mouths</h3>
          <ul>
            {fields.mouth
              .unwrap()
              .options.filter((mouth) => mouth !== "none")
              .map((mouth) => (
                <li key={mouth} title={mouth} aria-label={mouth}>
                  <AvatarGlyph part="mouth" value={mouth} />
                </li>
              ))}
          </ul>
        </section>
      </div>
    </div>
  </div>
);
