// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import {
  appearanceAccent,
  avatarExpression,
  defaultAppearance,
  resolveAppearance,
  ViberAppearanceSchema,
} from "../../../../apps/core/vibers/appearance";
import { AgentProfileSchema } from "../../../../apps/core/vibers/contracts";
import { AvatarShowcase } from "../../../../apps/desktop/features/vibers/appearance/AvatarShowcase";
import { CreateViberDialog } from "../../../../apps/desktop/features/vibers/CreateViberDialog";
import { ViberAvatar } from "../../../../apps/desktop/features/vibers/appearance/ViberAvatar";
import { viberProfile } from "../../../helpers/viber-fixtures";
import { mockDialog } from "../../../helpers/dialog";

const rpc = vi.fn();

const legacyAppearance = {
  version: 1,
  shape: "capsule",
  color: "#123aBc",
  device: "laptop",
  eyes: "wink",
  eyebrows: "sharp",
  glasses: "oversized",
  accessory: "headphones",
};

const atlasAppearance = {
  version: 2,
  face: "triangle",
  palette: "mint",
  customColor: "#34B98f",
  hair: "swoop",
  eyebrows: "focused",
  eyes: "wide",
  nose: "shine",
  mouth: "soft-smile",
  glasses: "none",
  headwear: "red-headset",
  neckwear: "striped-scarf",
  effect: "sparkles",
};

beforeEach(() => {
  mockDialog();
  rpc.mockResolvedValue({});
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  rpc.mockReset();
});

const pixelAppearance = {
  version: 3,
  shape: "cloud",
  color: "#28ac97",
  eyes: "happy",
  nose: "button",
  mouth: "grin",
  headwear: "none",
  eyewear: "square",
  neckwear: "scarf",
  extra: "none",
};

const loadAppearance = (appearance: unknown) =>
  AgentProfileSchema.parse({ ...viberProfile, appearance }).appearance;

it("validates appearances and defaults to no accessory", () => {
  const base = defaultAppearance();
  for (const input of [
    { version: 5 },
    { shape: "robot" },
    { accessory: "visor" },
    { colors: { body: "bad input" } },
    { colors: { ...base.colors, nonAvatarSlot: "#f3c3ff" } },
    { extra: true },
  ]) {
    expect(ViberAppearanceSchema.safeParse({ ...base, ...input }).success).toBe(false);
  }

  const { accessory, ...withoutAccessory } = base;
  expect(accessory).toBe("none");
  expect(ViberAppearanceSchema.parse(withoutAccessory).accessory).toBe("none");
  expect(appearanceAccent(base)).toBe(base.colors.body);

  expect(avatarExpression({ mood: "joyful", mouth: "none" })).toEqual({
    eyes: "happy",
    mouth: "none",
    brows: "none",
  });

  const fallback = resolveAppearance(undefined, viberProfile.id);
  expect(ViberAppearanceSchema.parse(fallback)).toEqual(fallback);
  expect(resolveAppearance(undefined, viberProfile.id)).toEqual(fallback);
});

it("upgrades profiles saved by every retired avatar system when they are read", () => {
  expect(loadAppearance(legacyAppearance)).toEqual({
    version: 4,
    shape: "blob",
    mood: "playful",
    colors: { body: "#123aBc" },
    accessory: "glasses",
  });

  expect(loadAppearance(atlasAppearance)).toEqual({
    version: 4,
    shape: "flame",
    mood: "curious",
    colors: { body: "#34B98f" },
    accessory: "none",
  });

  expect(loadAppearance({ ...defaultAppearance(), accessory: "headphones" })).toEqual(
    defaultAppearance(),
  );

  const { customColor: _customColor, ...paletteOnly } = atlasAppearance;
  expect(loadAppearance(paletteOnly)?.colors).toEqual({ body: "#63d97a" });

  expect(loadAppearance(pixelAppearance)).toEqual({
    version: 4,
    shape: "cloud",
    mood: "playful",
    colors: { body: "#28ac97" },
    accessory: "glasses",
  });

  expect(() => loadAppearance({ ...pixelAppearance, color: "bad input" })).toThrow();
  expect(() => loadAppearance({ ...pixelAppearance, version: 9 })).toThrow();
});

it("creates a Viber from colors, face parts and an accessory chosen on separate tabs", async () => {
  const saved = vi.fn();

  render(
    <CreateViberDialog
      profiles={[viberProfile]}
      profile={{ ...viberProfile, revision: 0, appearance: defaultAppearance() }}
      saved={saved}
      close={vi.fn()}
    />,
  );

  expect(screen.getByRole("tab", { name: "Shapes" }).getAttribute("aria-selected")).toBe("true");

  const region = (name: string) => within(screen.getByRole("region", { name }));
  expect(region("Base shapes").getAllByRole("button")).toHaveLength(6);
  fireEvent.click(region("Base shapes").getByRole("button", { name: "Cat" }));
  fireEvent.change(screen.getByLabelText("Custom color"), { target: { value: "#a7238f" } });
  expect(screen.queryByRole("button", { name: "Reset shade color" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Glow color"), { target: { value: "#00ff00" } });
  fireEvent.change(screen.getByLabelText("Shade color"), { target: { value: "#aabbcc" } });
  fireEvent.click(screen.getByRole("button", { name: "Reset shade color" }));

  fireEvent.click(screen.getByRole("tab", { name: "Face" }));
  fireEvent.click(region("Eyes").getByRole("button", { name: "Sleepy" }));
  fireEvent.click(region("Mood").getByRole("button", { name: "Curious" }));

  expect(region("Eyes").getByRole("button", { name: "Round" }).getAttribute("aria-pressed")).toBe(
    "true",
  );

  fireEvent.click(region("Mouth").getByRole("button", { name: "Cat" }));
  fireEvent.click(region("Brows").getByRole("button", { name: "Soft" }));

  fireEvent.click(screen.getByRole("tab", { name: "Accessories" }));

  expect(
    region("Accessory").getByRole("button", { name: "None" }).getAttribute("aria-pressed"),
  ).toBe("true");

  fireEvent.click(region("Accessory").getByRole("button", { name: "Crown" }));

  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New Viber" } });
  fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Reviews code" } });
  expect(screen.queryByLabelText("Instructions")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Create Viber" }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());

  expect(rpc).toHaveBeenCalledWith("profile.save", {
    expected_revision: null,
    profile: {
      ...viberProfile,
      name: "New Viber",
      description: "Reviews code",
      appearance: {
        version: 4,
        shape: "cat",
        mood: "curious",
        mouth: "cat",
        brows: "soft",
        colors: { body: "#a7238f", glow: "#00ff00" },
        accessory: "crown",
      },
    },
  });
});

it("randomizes the appearance from below the name without changing the name or submitting", () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);

  render(
    <CreateViberDialog
      profiles={[viberProfile]}
      profile={{
        ...viberProfile,
        name: "My Viber",
        revision: 0,
        appearance: defaultAppearance(),
      }}
      saved={vi.fn()}
      close={vi.fn()}
    />,
  );

  const name = screen.getByRole("textbox", { name: "Name" });
  const random = screen.getByRole("button", { name: "Random" });
  expect(name.closest("label")?.nextElementSibling).toBe(random);
  fireEvent.click(random);

  expect(screen.getByRole("img", { name: /^#b8f0d8 cat, relaxed mood/ })).toBeTruthy();
  expect((name as HTMLInputElement).value).toBe("My Viber");
  expect(rpc).not.toHaveBeenCalled();
});

it.each([
  { kind: "a saved appearance", appearance: { ...defaultAppearance(), mood: "fierce" as const } },
  { kind: "an absent appearance", appearance: undefined },
])(
  "preserves $kind on ordinary edit and saves the chosen parts on appearance edit",
  async ({ appearance }) => {
    const original = { ...viberProfile, appearance, description: "Existing profile summary" };
    const saved = vi.fn();
    const close = vi.fn();

    const dialog = render(
      <CreateViberDialog
        profiles={[viberProfile]}
        profile={original}
        saved={saved}
        close={close}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Renamed Viber" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(saved.mock.calls[0][0]).toEqual({ ...original, revision: 2, name: "Renamed Viber" });

    dialog.unmount();

    render(
      <CreateViberDialog
        profiles={[viberProfile]}
        profile={saved.mock.calls[0][0]}
        saved={saved}
        close={close}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Star" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(2));

    expect(saved.mock.calls[1][0]).toEqual({
      ...original,
      name: "Renamed Viber",
      revision: 3,
      appearance: { ...resolveAppearance(appearance, original.id), shape: "star" },
    });
  },
);

it("uses keyboard tab navigation and protects appearance edits after save failure", async () => {
  rpc.mockRejectedValue(new Error("Profile changed. Reload before saving."));
  const close = vi.fn();

  render(
    <CreateViberDialog
      profiles={[viberProfile]}
      profile={viberProfile}
      saved={vi.fn()}
      close={close}
    />,
  );

  const shape = screen.getByRole("tab", { name: "Shapes" });
  fireEvent.keyDown(shape, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Accessories" }));
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Face" }));

  fireEvent.click(
    within(screen.getByRole("region", { name: "Eyes" })).getByRole("button", { name: "Sleepy" }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  const confirm = screen.getByRole("dialog", { name: "Discard unsaved changes?" });
  fireEvent.click(within(confirm).getByRole("button", { name: "Keep editing" }));

  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Profile changed. Reload before saving.");
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole("img", { name: /sleepy eyes/ })).toBeTruthy();
});

const { shape, eyes, mouth, brows, accessory } = ViberAppearanceSchema.shape;

it.each(shape.options)("draws every %s variation as distinct vector art", (value) => {
  const markup = (props: Parameters<typeof ViberAvatar>[0]) => {
    const { container, unmount } = render(<ViberAvatar shape={value} {...props} />);
    const svg = container.querySelector("svg.viber-avatar")!.innerHTML;
    unmount();
    return svg.replaceAll(/_r_\w+_/g, "id");
  };

  const variations = [
    eyes.unwrap().options.map((option) => markup({ eyes: option })),
    mouth.unwrap().options.map((option) => markup({ mouth: option })),
    brows.unwrap().options.map((option) => markup({ brows: option })),
    accessory.unwrap().options.map((option) => markup({ accessory: option })),
    [markup({ variant: "icon" }), markup({ variant: "hero" })],
  ];

  for (const drawn of variations) {
    expect(new Set(drawn).size).toBe(drawn.length);
  }

  expect(markup({})).toBe(markup({ accessory: "none" }));
  expect(markup({ variant: "icon" })).not.toContain("<filter");
});

it("keeps gradient references separate between avatars and keeps features legible on dark bodies", () => {
  const { container } = render(
    <>
      <ViberAvatar />
      <ViberAvatar colors={{ body: "#101020" }} eyes="bars" />
    </>,
  );

  const ids = [...container.querySelectorAll("[id]")].map((element) => element.id);
  expect(new Set(ids).size).toBe(ids.length);

  const inks = [...container.querySelectorAll("rect")].map((rect) => rect.getAttribute("fill"));
  expect(inks).toEqual(["#12121f", "#12121f", "#f1efff", "#f1efff"]);
});

it("shows two heroes, one mascot per shape and the design system", () => {
  render(<AvatarShowcase />);

  expect(screen.getByRole("img", { name: "Cheerful lilac blob mascot" })).toBeTruthy();
  expect(screen.getByRole("img", { name: "Determined ember flame mascot" })).toBeTruthy();

  const items = (name: string, role: string) =>
    within(screen.getByRole("region", { name })).getAllByRole(role);

  expect(items("Mascot family", "img")).toHaveLength(shape.options.length);
  expect(items("Shapes", "listitem")).toHaveLength(shape.options.length);
  expect(items("Eyes", "listitem")).toHaveLength(eyes.unwrap().options.length);
  expect(items("Mouths", "listitem")).toHaveLength(mouth.unwrap().options.length - 1);
});
