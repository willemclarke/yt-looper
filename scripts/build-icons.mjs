// Renders src/icons/icon.svg to the PNG sizes Chrome needs. Run: npm run icons
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const svg = await readFile(new URL("../src/icons/icon.svg", import.meta.url), "utf8");
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [16, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`
  );
  const png = await page.screenshot({ omitBackground: true });
  await writeFile(new URL(`../src/icons/icon${size}.png`, import.meta.url), png);
  console.log(`icon${size}.png`);
}
await browser.close();
