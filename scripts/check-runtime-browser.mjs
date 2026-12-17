import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent(`<button onclick="this.textContent='Browser passed'">Run check</button>`);
  await page.getByRole("button", { name: "Run check" }).click();
  assert.equal(await page.getByRole("button", { name: "Browser passed" }).count(), 1);
  console.log("Headless Chromium " + browser.version() + ": click and DOM update verified");
} finally {
  await browser.close();
}
