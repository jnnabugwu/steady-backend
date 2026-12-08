import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { imagePath, IMAGES_DIR, loadCases } from "./cases.js";

/**
 * Downloads every case's photo into `evals/food/.images/` (git-ignored) and
 * shrinks it the way the app will before sending (steady decision record
 * "Steady is the food log, and photo estimates ship in 1.2.0"): JPEG, at most
 * about 1.15 megapixels, long side at most 1,568 px. Metadata is dropped.
 *
 * Already-fetched photos are skipped; pass --force to fetch them again.
 *
 *   npm run eval:food:images
 */

const MAX_LONG_SIDE = 1568;
/** 1.15 MP, as 1,268 × 951 for a 4:3 photo. */
const MAX_PIXELS = 1268 * 951;
const JPEG_QUALITY = 80;
/** Open Food Facts asks automated clients to name themselves. */
const USER_AGENT = "steady-food-eval/0.1 (open-source eval script)";

export function targetSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_LONG_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  return { width: Math.floor(width * scale), height: Math.floor(height * scale) };
}

async function fetchOne(url: string): Promise<Buffer> {
  const response = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

async function main(): Promise<void> {
  const force = process.argv.includes("--force");
  mkdirSync(IMAGES_DIR, { recursive: true });
  const cases = loadCases().filter((c) => c.imageUrl !== undefined);
  let fetched = 0;
  const failed: string[] = [];
  for (const c of cases) {
    const out = imagePath(c);
    if (!force && existsSync(out)) continue;
    try {
      const original = await fetchOne(c.imageUrl!);
      const image = sharp(original).autoOrient();
      // The size after EXIF orientation is applied, so a portrait phone photo
      // isn't fitted into a landscape box (and cropped).
      const { width, height } = (await sharp(original).metadata()).autoOrient;
      const size = targetSize(width, height);
      const jpeg = await image.resize(size.width, size.height).jpeg({ quality: JPEG_QUALITY }).toBuffer();
      writeFileSync(out, jpeg);
      fetched++;
      process.stdout.write(`${c.id}: ${size.width}x${size.height}, ${Math.round(jpeg.length / 1024)} KB\n`);
    } catch (error) {
      failed.push(`${c.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Open Food Facts and Google Cloud Storage are shared services: one at a time, gently.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  process.stdout.write(`\n${fetched} fetched, ${cases.length - fetched - failed.length} already there, ${failed.length} failed\n`);
  for (const line of failed) process.stdout.write(`  ${line}\n`);
  if (failed.length > 0) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
