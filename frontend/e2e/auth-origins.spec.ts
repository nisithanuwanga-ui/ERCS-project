import { expect, test } from "@playwright/test";

test("sign-in sends credentials to the real API and rejects an unknown account", async ({ page }) => {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill("integration@example.test");
  await page.locator('input[name="password"]').fill("VerificationPassword123!");
  const csrfResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/csrf");
  const loginResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/login");
  await page.getByRole("button", { name: /sign in/i }).click();
  expect((await csrfResponse).ok()).toBe(true);
  expect((await loginResponse).status()).toBe(401);
  await expect(page.getByText(/invalid email or password/i)).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText(/authentication successful/i)).toHaveCount(0);
});

test("classic login keeps its UI and uses real failed authentication", async ({ page }) => {
  await page.goto("/login/classic");
  await page.locator("#email").fill("integration@example.test");
  await page.locator("#password").fill("VerificationPassword123!");
  const csrfResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/csrf");
  const loginResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/login");
  await page.getByRole("button", { name: /sign in securely/i }).click();
  expect((await csrfResponse).ok()).toBe(true);
  expect((await loginResponse).status()).toBe(401);
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.getByText("Authentication successful")).toHaveCount(0);
  await expect(page).toHaveURL(/\/login\/classic$/);
  await page.getByRole("link", { name: "Contact support" }).click();
  await expect(page).toHaveURL(/\/support$/);
});
