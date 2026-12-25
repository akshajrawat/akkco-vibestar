import { useId, useRef, useState, type ReactNode } from "react";
import { Circle, Crown, Eye, Minus, RotateCcw } from "lucide-react";

import {
  avatarExpression,
  avatarPalette,
  ViberAppearanceSchema,
  type ViberAppearance,
} from "../../../../core/vibers/appearance";
import { AvatarGlyph, avatarInk } from "./AvatarFeatures";
import { ViberAvatar } from "./ViberAvatar";

const tabs = [
  { key: "shape", label: "Shapes", icon: Circle },
  { key: "face", label: "Face", icon: Eye },
  { key: "accessories", label: "Accessories", icon: Crown },
] as const;

const colorFields = [
  ["shade", "Shade"],
  ["glow", "Glow"],
  ["rim", "Rim light"],
  ["features", "Features"],
] as const;

const fields = ViberAppearanceSchema.shape;

const optionLabel = (value: string) =>
  value.replaceAll("-", " ").replace(/^./, (letter) => letter.toUpperCase());

const OptionGroup = <T extends string>({
  label,
  className = "",
  options,
  selected,
  select,
  preview,
}: {
  label: string;
  className?: string;
  options: readonly T[];
  selected: T;
  select: (value: T) => void;
  preview: (value: T) => ReactNode;
}) => (
  <section aria-label={label} className="avatar-part-group">
    <header className="avatar-part-heading">
      <h3>{label}</h3>
    </header>
    <div className={`avatar-options ${className}`}>
      {options.map((value) => (
        <button
          type="button"
          key={value}
          aria-pressed={selected === value}
          onClick={() => select(value)}
        >
          {value === "none" ? (
            <span className="avatar-empty-option" aria-hidden="true">
              <Minus size={14} />
            </span>
          ) : (
            preview(value)
          )}
          <small>{optionLabel(value)}</small>
        </button>
      ))}
    </div>
  </section>
);

export const AvatarBuilder = ({
  appearance,
  change,
}: {
  appearance: ViberAppearance;
  change: (appearance: ViberAppearance) => void;
}) => {
  const [active, setActive] = useState<(typeof tabs)[number]["key"]>("shape");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const colorInputs = useRef<Record<string, HTMLInputElement | null>>({});
  const id = useId();

  const expression = avatarExpression(appearance);

  const changeColor = (field: (typeof colorFields)[number][0], color?: string) => {
    const colors = { ...appearance.colors };
    if (color) {
      colors[field] = color;
    } else {
      delete colors[field];
    }

    change({ ...appearance, colors });
  };

  const changeBody = (colors: ViberAppearance["colors"]) => {
    const { features } = appearance.colors;
    change({ ...appearance, colors: features ? { ...colors, features } : colors });
  };

  const changeMood = (mood: ViberAppearance["mood"]) => {
    const { eyes: _eyes, mouth: _mouth, brows: _brows, ...rest } = appearance;
    change({ ...rest, mood });
  };

  return (
    <section className="avatar-builder min-w-0" aria-label="Appearance">
      <div role="tablist" aria-label="Appearance categories" className="avatar-categories">
        {tabs.map(({ key, label, icon: Icon }, index) => (
          <button
            key={key}
            ref={(element) => {
              tabRefs.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`${id}-${key}`}
            aria-controls={`${id}-options`}
            aria-selected={active === key}
            tabIndex={active === key ? 0 : -1}
            onClick={() => setActive(key)}
            onKeyDown={(event) => {
              let next: number;
              if (event.key === "ArrowRight") {
                next = (index + 1) % tabs.length;
              } else if (event.key === "ArrowLeft") {
                next = (index + tabs.length - 1) % tabs.length;
              } else if (event.key === "Home") {
                next = 0;
              } else if (event.key === "End") {
                next = tabs.length - 1;
              } else {
                return;
              }

              event.preventDefault();
              const nextTab = tabs[next];
              if (nextTab) {
                setActive(nextTab.key);
              }

              tabRefs.current[next]?.focus();
            }}
          >
            <Icon size={16} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`${id}-options`} aria-labelledby={`${id}-${active}`}>
        {active === "shape" && (
          <>
            <OptionGroup
              label="Base shapes"
              className="avatar-shapes"
              options={fields.shape.options}
              selected={appearance.shape}
              select={(shape) => change({ ...appearance, shape })}
              preview={(shape) => <ViberAvatar {...appearance} shape={shape} />}
            />
            <section aria-label="Color" className="avatar-part-group">
              <header className="avatar-part-heading">
                <h3>Color</h3>
              </header>
              <div className="avatar-colors">
                {Object.entries(avatarPalette).map(([key, colors]) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={appearance.colors.body.toLowerCase() === colors.body}
                    aria-label={optionLabel(key)}
                    title={optionLabel(key)}
                    style={{
                      background: `linear-gradient(160deg, ${colors.body} 35%, ${colors.shade})`,
                    }}
                    onClick={() => changeBody(colors)}
                  />
                ))}
                <label>
                  <input
                    type="color"
                    value={appearance.colors.body}
                    onChange={(event) => changeBody({ body: event.target.value })}
                  />
                  Custom color
                </label>
              </div>
            </section>
            <section aria-label="Color details" className="avatar-part-group">
              <header className="avatar-part-heading">
                <h3>Color details</h3>
              </header>
              <div className="avatar-color-details">
                {colorFields.map(([field, label]) => (
                  <div key={field} className="avatar-part-color">
                    <input
                      ref={(element) => {
                        colorInputs.current[field] = element;
                      }}
                      type="color"
                      aria-label={`${label} color`}
                      title={`${label} color`}
                      value={
                        field === "features"
                          ? avatarInk(appearance.colors)
                          : (appearance.colors[field] ?? appearance.colors.body)
                      }
                      onChange={(event) => changeColor(field, event.currentTarget.value)}
                    />
                    <small>{label}</small>
                    {appearance.colors[field] && (
                      <button
                        type="button"
                        aria-label={`Reset ${label.toLowerCase()} color`}
                        title="Match the body color"
                        onClick={() => {
                          colorInputs.current[field]?.focus();
                          changeColor(field);
                        }}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          </>
        )}

        {active === "face" && (
          <>
            <OptionGroup
              label="Mood"
              className="avatar-shapes"
              options={fields.mood.options}
              selected={appearance.mood}
              select={changeMood}
              preview={(mood) => (
                <ViberAvatar shape={appearance.shape} colors={appearance.colors} mood={mood} />
              )}
            />
            <OptionGroup
              label="Eyes"
              options={fields.eyes.unwrap().options}
              selected={expression.eyes}
              select={(eyes) => change({ ...appearance, eyes })}
              preview={(eyes) => <AvatarGlyph part="eyes" value={eyes} />}
            />
            <OptionGroup
              label="Mouth"
              options={fields.mouth.unwrap().options}
              selected={expression.mouth}
              select={(mouth) => change({ ...appearance, mouth })}
              preview={(mouth) => <AvatarGlyph part="mouth" value={mouth} />}
            />
            <OptionGroup
              label="Brows"
              options={fields.brows.unwrap().options}
              selected={expression.brows}
              select={(brows) => change({ ...appearance, brows })}
              preview={(brows) => <AvatarGlyph part="brows" value={brows} />}
            />
          </>
        )}

        {active === "accessories" && (
          <OptionGroup
            label="Accessory"
            className="avatar-shapes"
            options={fields.accessory.unwrap().options}
            selected={appearance.accessory}
            select={(accessory) => change({ ...appearance, accessory })}
            preview={(accessory) => <ViberAvatar {...appearance} accessory={accessory} />}
          />
        )}
      </div>
    </section>
  );
};
