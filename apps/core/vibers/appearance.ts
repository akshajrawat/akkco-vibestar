import { z } from "zod";

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

const AvatarColorsSchema = z.strictObject({
  body: hexColor,
  shade: hexColor.optional(),
  glow: hexColor.optional(),
  rim: hexColor.optional(),
  features: hexColor.optional(),
});

/** Mood supplies the expression. Eyes, mouth and brows override it individually. */
export const ViberAppearanceSchema = z.strictObject({
  version: z.literal(4),
  shape: z.enum(["blob", "square", "cloud", "cat", "flame", "star"]),
  mood: z.enum([
    "cheerful",
    "calm",
    "joyful",
    "determined",
    "relaxed",
    "curious",
    "fierce",
    "playful",
  ]),
  eyes: z.enum(["bars", "happy", "sleepy", "round", "fierce"]).optional(),
  mouth: z.enum(["none", "smile", "grin", "flat", "cat", "open"]).optional(),
  brows: z.enum(["none", "determined", "raised", "soft"]).optional(),
  colors: AvatarColorsSchema,
  accessory: z.enum(["none", "crown", "halo", "sprout", "bow", "glasses"]).default("none"),
});

export type ViberAppearance = z.infer<typeof ViberAppearanceSchema>;
export type AvatarColors = ViberAppearance["colors"];

export const avatarPalette = {
  lilac: { body: "#cfd0ff", shade: "#7b61ff", glow: "#7c5cff", rim: "#ffc9f8" },
  periwinkle: { body: "#b9c6ff", shade: "#5b78f6", glow: "#5674ff" },
  violet: { body: "#8f7dff", shade: "#5a3df0", glow: "#6d4dff" },
  ember: { body: "#ffdab6", shade: "#f0804a", glow: "#ff7a2e", rim: "#fff1df" },
  mint: { body: "#b8f0d8", shade: "#35b98c", glow: "#2fd39b" },
  sky: { body: "#b5e2ff", shade: "#3797ea", glow: "#36a2ff" },
  rose: { body: "#ffc4dc", shade: "#ee5f9b", glow: "#ff5fa5" },
  honey: { body: "#ffe29a", shade: "#eba32a", glow: "#ffb52e" },
} satisfies Record<string, AvatarColors>;

type Expression = Required<Pick<ViberAppearance, "eyes" | "mouth" | "brows">>;

const moods: Record<ViberAppearance["mood"], Expression> = {
  cheerful: { eyes: "bars", mouth: "smile", brows: "none" },
  calm: { eyes: "bars", mouth: "none", brows: "none" },
  joyful: { eyes: "happy", mouth: "grin", brows: "none" },
  determined: { eyes: "bars", mouth: "smile", brows: "determined" },
  relaxed: { eyes: "sleepy", mouth: "flat", brows: "none" },
  curious: { eyes: "round", mouth: "open", brows: "raised" },
  fierce: { eyes: "fierce", mouth: "flat", brows: "none" },
  playful: { eyes: "happy", mouth: "cat", brows: "none" },
};

export const avatarExpression = ({
  mood,
  eyes = moods[mood].eyes,
  mouth = moods[mood].mouth,
  brows = moods[mood].brows,
}: Pick<ViberAppearance, "mood" | "eyes" | "mouth" | "brows">): Expression => ({
  eyes,
  mouth,
  brows,
});

export const defaultAppearance = (): ViberAppearance => ({
  version: 4,
  shape: "blob",
  mood: "cheerful",
  colors: avatarPalette.lilac,
  accessory: "none",
});

const { shape: shapeField, mood: moodField } = ViberAppearanceSchema.shape;
const palettes = Object.values(avatarPalette);

export const randomAppearance = (): ViberAppearance => {
  const pick = <T>(options: readonly T[]): T => {
    const choice = options[Math.floor(Math.random() * options.length)];
    if (choice === undefined) {
      throw new Error("Cannot choose from an empty appearance option list.");
    }

    return choice;
  };

  return {
    ...defaultAppearance(),
    shape: pick(shapeField.options),
    mood: pick(moodField.options),
    colors: pick(palettes),
  };
};

export const resolveAppearance = (
  appearance: ViberAppearance | undefined,
  profileId: string,
): ViberAppearance => {
  if (appearance) {
    return appearance;
  }

  let seed = 0;
  for (const character of profileId) {
    seed = (seed * 31 + character.charCodeAt(0)) >>> 0;
  }

  const shape = shapeField.options[Math.floor(seed / palettes.length) % shapeField.options.length];
  const colors = palettes[seed % palettes.length];
  if (!shape || !colors) {
    throw new Error("Missing appearance options.");
  }

  return {
    ...defaultAppearance(),
    shape,
    colors,
  };
};

export const appearanceAccent = (appearance?: ViberAppearance) =>
  appearance?.colors.body ?? "#2478ff";
