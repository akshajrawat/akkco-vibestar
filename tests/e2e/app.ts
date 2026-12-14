import type { Page } from "@playwright/test";

import { expect } from "./fixtures";

export const sidebar = (page: Page) =>
  page.getByRole("complementary", { name: "Workspace navigation" });

export const sidebarViber = (page: Page, name: string) =>
  sidebar(page)
    .getByRole("region", { name: "Vibers" })
    .getByRole("button", { name: new RegExp(`^${name}\\b`) });

export const createViber = async (page: Page, name: string) => {
  await sidebar(page).getByRole("button", { name: "Create Viber", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Viber profile" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  await dialog.getByRole("button", { name: "Create Viber", exact: true }).click();
  await expect(page.getByRole("region", { name: `Chat with ${name}` })).toBeVisible();
};
