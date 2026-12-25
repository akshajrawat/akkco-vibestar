import { createViber, sidebarViber } from "./app";
import { expect, test } from "./fixtures";

test("creates a Viber whose chat and composer survive a restart", async ({ vibestar }) => {
  let page = await vibestar.launch();

  await createViber(page, "Ada");

  await expect(sidebarViber(page, "Ada")).toBeVisible();
  const chat = page.getByRole("region", { name: "Chat with Ada" });
  await expect(chat.getByRole("textbox", { name: "Message Ada" })).toBeVisible();
  await expect(chat.getByRole("button", { name: "Send message" })).toBeDisabled();

  await chat.getByRole("combobox", { name: "Model" }).click();
  const providers = page.getByRole("group", { name: "Model providers" });
  for (const provider of ["Codex", "Antigravity", "OpenCode", "Claude Code"]) {
    await expect(providers.getByRole("button", { name: provider, exact: true })).toBeVisible();
  }

  // The Codex CLI is stubbed to fail, so the model list shows the core's detection error.
  await expect(page.getByRole("listbox", { name: "Model" }).getByRole("status")).toContainText(
    "codex is disabled in e2e tests",
  );

  page = await vibestar.launch();
  await sidebarViber(page, "Ada").click();
  await expect(page.getByRole("textbox", { name: "Message Ada" })).toBeVisible();
});

test("renames a Viber from its sidebar menu", async ({ vibestar }) => {
  let page = await vibestar.launch();
  await createViber(page, "Ada");

  await sidebarViber(page, "Ada").click({ button: "right" });

  await page
    .getByRole("group", { name: "Actions for Ada" })
    .getByRole("button", { name: "Edit" })
    .click();

  const dialog = page.getByRole("dialog", { name: "Edit Viber" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Grace");
  await dialog.getByRole("button", { name: "Save changes" }).click();

  await expect(dialog).toBeHidden();
  await expect(sidebarViber(page, "Grace")).toBeVisible();
  await expect(sidebarViber(page, "Ada")).toHaveCount(0);

  page = await vibestar.launch();
  await expect(sidebarViber(page, "Grace")).toBeVisible();
  await expect(sidebarViber(page, "Ada")).toHaveCount(0);
});

test("deletes a Viber only after confirmation", async ({ vibestar }) => {
  let page = await vibestar.launch();
  await createViber(page, "Ada");
  await createViber(page, "Bo");

  const openDelete = async () => {
    await sidebarViber(page, "Ada").click({ button: "right" });

    await page
      .getByRole("group", { name: "Actions for Ada" })
      .getByRole("button", { name: "Delete" })
      .click();

    const confirmation = page.getByRole("dialog", { name: "Delete Viber" });
    await expect(confirmation.getByRole("heading", { name: "Delete Ada?" })).toBeVisible();
    return confirmation;
  };

  await (await openDelete()).getByRole("button", { name: "Cancel" }).click();
  await expect(sidebarViber(page, "Ada")).toBeVisible();

  const confirmation = await openDelete();
  await confirmation.getByRole("button", { name: "Delete Viber" }).click();
  await expect(confirmation).toBeHidden();
  await expect(sidebarViber(page, "Ada")).toHaveCount(0);

  page = await vibestar.launch();
  await expect(sidebarViber(page, "Bo")).toBeVisible();
  await expect(sidebarViber(page, "Ada")).toHaveCount(0);
});
