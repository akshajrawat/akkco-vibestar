import { createViber, sidebar } from "./app";
import { expect, test } from "./fixtures";

test("saves settings on close and applies them after a restart", async ({ vibestar }) => {
  let page = await vibestar.launch();
  const syncMemory = sidebar(page).getByRole("button", { name: /^Sync memory/ });
  await expect(syncMemory).toBeVisible();

  await sidebar(page).getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const memory = settings.getByRole("switch", { name: "Enable memory" });
  const talk = settings.getByRole("switch", { name: "Allow Vibers to talk with each other" });
  await expect(memory).toBeChecked();
  await expect(talk).toBeChecked();

  await memory.click();
  await talk.click();
  await settings.getByRole("combobox", { name: "Default permissions" }).click();

  await page
    .getByRole("listbox", { name: "Default permissions" })
    .getByRole("option", { name: /^Supervised/ })
    .click();

  await settings.getByRole("button", { name: "Close Settings" }).click();

  await expect(settings).toBeHidden();
  await expect(syncMemory).toBeHidden();

  page = await vibestar.launch();
  await expect(sidebar(page).getByRole("button", { name: /^Sync memory/ })).toBeHidden();
  await createViber(page, "Ada");
  await expect(page.getByRole("button", { name: "Permissions" })).toHaveText("Supervised");

  await sidebar(page).getByRole("button", { name: "Settings" }).click();
  const reopened = page.getByRole("dialog", { name: "Settings" });
  await expect(reopened.getByRole("switch", { name: "Enable memory" })).not.toBeChecked();

  await expect(
    reopened.getByRole("switch", { name: "Allow Vibers to talk with each other" }),
  ).not.toBeChecked();
});

test("opens every settings section without renderer errors", async ({ vibestar }) => {
  const page = await vibestar.launch();
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await sidebar(page).getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const sections = settings.getByRole("navigation", { name: "Settings sections" });
  const header = settings.getByRole("banner").filter({ hasText: /^Settings/ });

  for (const section of [
    "AI Providers",
    "Source Control",
    "Repositories",
    "Execution",
    "Storage",
    "General",
  ]) {
    await sections.getByRole("button", { name: section, exact: true }).click();
    await expect(header).toContainText(section);
  }

  expect(errors).toEqual([]);
});
