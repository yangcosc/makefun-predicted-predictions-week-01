// Sandbox entrypoint for the predicted-predictions entry.
//
// The sandbox has no network access and holds no secrets, so this program
// cannot (and does not try to) place orders or talk to an exchange. The live
// bot runs on infrastructure we operate ourselves; it produces a
// PREDICTED.json bind receipt there. All this entrypoint does is validate
// that receipt file and copy its exact bytes to the output directory, so the
// submitted artifact is precisely the file the live bot produced.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 16384;
const FILE_NAME = "PREDICTED.json";
// "mf1:" followed by exactly 40 lowercase base32 characters (a-z and 2-7).
const CLIENT_ORDER_ID_PATTERN = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A value counts as a placeholder when it still carries template markers
// instead of real data: angle-bracket slots, braces, or tell-tale words.
function looksLikePlaceholder(value: string): boolean {
  const lowered = value.toLowerCase();
  return (
    value.includes("<") ||
    value.includes(">") ||
    value.includes("{{") ||
    value.includes("}}") ||
    lowered.includes("placeholder") ||
    lowered.includes("todo") ||
    lowered.includes("replace_me") ||
    lowered.includes("replace-me") ||
    lowered.includes("example")
  );
}

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR || "/bot";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const inputPath = join(botDir, FILE_NAME);
  const outputPath = join(outputDir, FILE_NAME);

  let raw: Buffer;
  try {
    raw = readFileSync(inputPath);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    fail(`cannot read ${FILE_NAME} at ${inputPath}: ${reason}`);
  }

  if (raw.length === 0) {
    fail(`${FILE_NAME} is empty`);
  }
  if (raw.length > MAX_BYTES) {
    fail(
      `${FILE_NAME} is ${raw.length} bytes, exceeding the ${MAX_BYTES}-byte limit`,
    );
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    fail(`${FILE_NAME} is not valid UTF-8`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    fail(`${FILE_NAME} is not valid JSON: ${reason}`);
  }

  if (!isRecord(parsed)) {
    fail(`${FILE_NAME} top level must be a JSON object`);
  }

  const handle = parsed.handle;
  if (typeof handle !== "string" || handle.trim() === "") {
    fail("handle is missing or empty");
  }
  if (
    handle.includes("<") ||
    handle.includes(">") ||
    /placeholder/i.test(handle)
  ) {
    fail(`handle ${JSON.stringify(handle)} is a placeholder, not a real handle`);
  }

  const order = parsed.order;
  if (!isRecord(order)) {
    fail("order must be an object");
  }

  const clientOrderId = order.client_order_id;
  if (
    typeof clientOrderId !== "string" ||
    !CLIENT_ORDER_ID_PATTERN.test(clientOrderId)
  ) {
    fail(
      "order.client_order_id does not match the required format " +
        "(mf1: followed by 40 lowercase base32 characters)",
    );
  }

  if (order.symbol !== "BTC-USD") {
    fail(
      `order.symbol ${JSON.stringify(order.symbol)} does not match the required "BTC-USD"`,
    );
  }
  if (order.asset_class !== "crypto") {
    fail(
      `order.asset_class ${JSON.stringify(order.asset_class)} does not match the required "crypto"`,
    );
  }

  const receipt = parsed.receipt;
  if (!isRecord(receipt)) {
    fail("receipt must be an object");
  }

  const signature = receipt.signature;
  if (typeof signature !== "string" || signature.trim() === "") {
    fail("receipt.signature is missing or empty (placeholder not allowed)");
  }
  if (looksLikePlaceholder(signature)) {
    fail("receipt.signature is a placeholder, not a real signature");
  }

  if (
    "client_order_id" in receipt &&
    receipt.client_order_id !== clientOrderId
  ) {
    fail(
      "receipt.client_order_id does not match order.client_order_id",
    );
  }

  // Everything validated; only now touch the output directory, writing the
  // original bytes unchanged so repeat runs produce identical output.
  try {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(outputPath, raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    fail(`cannot write ${outputPath}: ${reason}`);
  }

  console.log(
    `validated ${FILE_NAME} (${raw.length} bytes, BTC-USD) and copied it to ${outputPath}`,
  );
}

main();
