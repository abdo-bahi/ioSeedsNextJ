/**
 * Mirror the canonical sketch into the Arduino sketch folder.
 *
 * The Arduino IDE needs <folder>/<folder>.ino, so the maintained copy in
 * firmware/ is duplicated at espCode/fristTest/fristTest.ino. Flashing a stale
 * or half-written duplicate is hard to spot (the build still succeeds), so
 * this script copies it, then verifies size and SHA-256 and exits non-zero on
 * any mismatch.
 *
 * Usage: npm run sync:fw
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(root, "firmware", "sensor_esp32.ino");
const DST = join(root, "espCode", "fristTest", "fristTest.ino");

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

const src = readFileSync(SRC);
if (src.length < 1000) {
  console.error(`✗ ${SRC} is only ${src.length} bytes — refusing to copy.`);
  process.exit(1);
}

writeFileSync(DST, src);

const dst = readFileSync(DST);
if (sha(src) !== sha(dst)) {
  console.error("✗ copy verification failed");
  process.exit(1);
}

const version = /#define FW_VERSION "([^"]+)"/.exec(src.toString())?.[1] ?? "unknown";
const lines = src.toString().split("\n").length;
console.log(`✓ synced ${lines} lines, FW_VERSION ${version}`);
console.log(`  sha256 ${sha(src).slice(0, 16)}…`);
