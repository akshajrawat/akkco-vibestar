import { expect, test } from "./fixtures";

test("boots into the empty workspace with the core reachable over IPC", async ({ vibestar }) => {
  const page = await vibestar.launch();
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));

  await expect(page.getByRole("heading", { name: "Create your first Viber" })).toBeVisible();
  await expect(page.getByText("No vibers created yet")).toBeVisible();

  await page.keyboard.press("Control+Shift+P");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("textbox", { name: "Search commands" }).fill("Computer");
  await palette.getByRole("option", { name: /^Computer/ }).click();

  // Only the core process runs the (stubbed) docker binary, so its error proves the round trip.
  await expect(
    page.getByRole("complementary", { name: "Computer" }).getByRole("alert"),
  ).toContainText(/(docker|systemctl) is disabled in e2e tests/);

  expect(errors).toEqual([]);
});
