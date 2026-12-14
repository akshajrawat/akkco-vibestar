import { createViber, sidebar } from "./app";
import { expect, test } from "./fixtures";

test("creates a team from two Vibers and keeps it after a restart", async ({ vibestar }) => {
  let page = await vibestar.launch();
  await createViber(page, "Ada");
  await createViber(page, "Bo");

  await sidebar(page).getByRole("button", { name: "Create Viber", exact: true }).click();
  await page.getByRole("tab", { name: "Teams" }).click();
  const dialog = page.getByRole("dialog", { name: "Create team profile" });
  const submit = dialog.getByRole("button", { name: "Create Team", exact: true });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Launch crew");
  const members = dialog.getByRole("group", { name: /^Team members/ });
  await members.getByText("Ada", { exact: true }).click();
  await expect(members.getByRole("checkbox", { name: "Ada" })).toBeChecked();
  await expect(submit).toBeDisabled();
  await members.getByText("Bo", { exact: true }).click();
  await submit.click();

  await expect(dialog).toBeHidden();

  const team = sidebar(page)
    .getByRole("region", { name: "Teams" })
    .getByRole("button", { name: /^Launch crew\b/ });

  await expect(team).toBeVisible();

  page = await vibestar.launch();

  await sidebar(page)
    .getByRole("region", { name: "Teams" })
    .getByRole("button", { name: /^Launch crew\b/ })
    .click();

  await expect(page.getByRole("main")).toContainText("Launch crew");
});
