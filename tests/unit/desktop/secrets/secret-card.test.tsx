// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { SecretRequest } from "../../../../apps/core/tools/secrets/contracts";
import { SecretCard } from "../../../../apps/desktop/features/secrets/SecretCard";

afterEach(cleanup);

const request: SecretRequest = {
  id: "secret-1",
  reason: "The deploy CLI needs your API key.",
  env_var: "DEPLOY_TOKEN",
  created_at: "2026-12-13T00:00:00.000Z",
};

const card = () => screen.queryByRole("region", { name: "Secret request: DEPLOY_TOKEN" });

it("shows the reason and variable with a masked input that browsers do not autofill", () => {
  render(<SecretCard request={request} respond={vi.fn()} />);

  expect(screen.getByText("The deploy CLI needs your API key.")).toBeTruthy();
  expect(screen.getByText("DEPLOY_TOKEN")).toBeTruthy();
  const input = screen.getByLabelText("Value for DEPLOY_TOKEN");
  expect(input.getAttribute("type")).toBe("password");
  expect(input.getAttribute("autocomplete")).toBe("off");
  expect(screen.getByRole("button", { name: "Provide" }).hasAttribute("disabled")).toBe(true);
});

it("provides the entered value and removes the card", async () => {
  const respond = vi.fn().mockResolvedValue(null);
  render(<SecretCard request={request} respond={respond} />);

  fireEvent.change(screen.getByLabelText("Value for DEPLOY_TOKEN"), {
    target: { value: "tok-123456" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Provide" }));

  await waitFor(() => expect(card()).toBeNull());
  expect(respond).toHaveBeenCalledWith("tok-123456");
});

it("denies without sending a value", async () => {
  const respond = vi.fn().mockResolvedValue(null);
  render(<SecretCard request={request} respond={respond} />);

  fireEvent.change(screen.getByLabelText("Value for DEPLOY_TOKEN"), {
    target: { value: "typed-but-denied" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Deny" }));

  await waitFor(() => expect(card()).toBeNull());
  expect(respond).toHaveBeenCalledWith(undefined);
});

it("keeps the card open with the error when the request is no longer pending", async () => {
  const respond = vi.fn().mockRejectedValue(new Error("This secret request is no longer pending."));
  render(<SecretCard request={request} respond={respond} />);

  fireEvent.click(screen.getByRole("button", { name: "Deny" }));

  expect((await screen.findByRole("alert")).textContent).toContain("no longer pending");
  expect(card()).toBeTruthy();
});
