import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  counterCartridge,
  testCartridge,
  tetrisSampleCartridge,
} from "./test-cartridge.mjs";

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__networkAudit = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = (...args) => {
      window.__networkAudit.push({ type: "fetch", target: String(args[0]) });
      return origFetch(...args);
    };
    const origBeacon = navigator.sendBeacon?.bind(navigator);
    if (origBeacon) {
      navigator.sendBeacon = (url, data) => {
        window.__networkAudit.push({
          type: "beacon",
          target: String(url),
          hasData: data != null,
        });
        return origBeacon(url, data);
      };
    }
    const origXhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      window.__networkAudit.push({
        type: "xhr",
        target: `${method} ${String(url)}`,
      });
      return origXhrOpen.call(this, method, url, ...rest);
    };
  });

  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
});

test("computes ROM SHA-256 locally, matches exact effect pack, shows No compatible pack on mismatch, and sends zero ROM bytes over the network", async ({
  page,
}, testInfo) => {
  const networkEvents = [];
  page.on("request", (request) =>
    networkEvents.push({
      type: "http",
      method: request.method(),
      url: request.url(),
      postDataLength: request.postDataBuffer()?.length ?? 0,
    }),
  );
  page.on("websocket", (socket) =>
    networkEvents.push({ type: "websocket", url: socket.url() }),
  );
  await page.evaluate(() => {
    window.__networkAudit = [];
  });

  const summit = testCartridge();
  const summitHash = sha256Hex(summit.buffer);
  const counter = counterCartridge();
  const counterHash = sha256Hex(counter.buffer);

  const picker = page.getByLabel("Local ROM");

  // 1. Exact ROM SHA-256 match selects the bundled sample effect pack
  await picker.setInputFiles(summit);
  await expect(page.getByRole("status")).toHaveText("Loaded Summit.gb");
  await expect(page.getByTestId("rom-sha256")).toHaveText(summitHash);
  await expect(page.getByTestId("effect-pack-status")).toHaveText(
    "Summit Test Cartridge Pack (v1.0.0)",
  );
  await expect(page.getByTestId("effect-list").locator("li")).toHaveCount(3);
  await expect(page.getByTestId("effect-list")).toContainText("Invert D-Pad");
  await expect(page.getByTestId("effect-list")).toContainText(
    "Boost WRAM Counter",
  );
  await expect(page.getByTestId("effect-list")).toContainText(
    "Freeze HRAM Flag",
  );

  await testInfo.attach("Matched effect pack UI", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  // 2. Unload and load an unregistered ROM -> exact "No compatible pack"
  await page.getByRole("button", { name: "Unload ROM" }).click();
  await expect(picker).toBeEnabled();

  await picker.setInputFiles(counter);
  await expect(page.getByRole("status")).toHaveText("Loaded Counter.gb");
  await expect(page.getByTestId("rom-sha256")).toHaveText(counterHash);
  await expect(page.getByTestId("effect-pack-status")).toHaveText(
    "No compatible pack",
  );
  await expect(page.getByTestId("effect-list")).toHaveCount(0);

  await testInfo.attach("No compatible pack UI", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  // 3. Switch back to the matched ROM -> pack re-appears cleanly with zero stale state
  await page.getByRole("button", { name: "Unload ROM" }).click();
  await picker.setInputFiles(summit);
  await expect(page.getByTestId("rom-sha256")).toHaveText(summitHash);
  await expect(page.getByTestId("effect-pack-status")).toHaveText(
    "Summit Test Cartridge Pack (v1.0.0)",
  );

  // Verify zero network traffic (HTTP, WebSocket, fetch, XHR, sendBeacon) after ROM selection
  const pageAudit = await page.evaluate(() => window.__networkAudit);
  expect(networkEvents).toEqual([]);
  expect(pageAudit).toEqual([]);
});

test("matches Tetris sample pack by SHA-256, activates Random Blocks on a frame boundary, and shows active UI indicator", async ({
  page,
}, testInfo) => {
  const tetris = tetrisSampleCartridge();
  const tetrisHash = sha256Hex(tetris.buffer);

  await page.getByLabel("Local ROM").setInputFiles(tetris);
  await expect(page.getByRole("status").first()).toContainText(
    "Loaded TetrisSample.gb",
  );
  await expect(page.getByTestId("rom-sha256")).toHaveText(tetrisHash);
  await expect(page.getByTestId("effect-pack-status")).toHaveText(
    "Tetris Sample Pack (v1.0.0)",
  );

  const trigger = page.getByTestId("trigger-effect-random-blocks");
  await expect(trigger).toBeEnabled();
  await trigger.click();

  await expect(page.getByTestId("active-effect-banner")).toContainText(
    "Active: Random Blocks",
  );
  const pieceText = await page.getByTestId("spawned-piece").innerText();
  expect(["I", "O", "T", "S", "Z", "J", "L"]).toContain(pieceText.trim());
  await expect(trigger).toBeDisabled();

  await testInfo.attach("Tetris Random Blocks active UI", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});
