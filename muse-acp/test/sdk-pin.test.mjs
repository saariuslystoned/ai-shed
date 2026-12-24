// #64: the muse bridge and its adapter child must resolve the same single
// @agentclientprotocol/sdk copy as acpx, not a second nested install.
import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const readJson = (relative) =>
  JSON.parse(readFileSync(path.join(here, relative), "utf8"));

const bridgeManifest = readJson("../package.json");
const bridgeLock = readJson("../package-lock.json");
const adapterManifest = readJson("../../muse-agent-acp/package.json");
const adapterLock = readJson("../../muse-agent-acp/package-lock.json");

const SDK = "@agentclientprotocol/sdk";
const topLevel = bridgeLock.packages["node_modules/@agentclientprotocol/sdk"];
const acpxRange =
  bridgeLock.packages["node_modules/acpx"]?.dependencies?.[SDK];

test("muse-acp lock keeps one deduped @agentclientprotocol/sdk copy", () => {
  assert.ok(topLevel, "top-level SDK install must exist");
  assert.equal(
    bridgeLock.packages["node_modules/acpx/node_modules/@agentclientprotocol/sdk"],
    undefined,
    "acpx must not carry a nested second SDK copy",
  );
  assert.ok(acpxRange, "acpx must declare its SDK dependency");
  assert.equal(topLevel.version, "2.15.0");
});

test("muse bridge and adapter pin the same SDK version acpx resolves", () => {
  assert.equal(bridgeManifest.dependencies[SDK], topLevel.version);
  assert.equal(adapterManifest.dependencies[SDK], topLevel.version);
  assert.equal(
    adapterLock.packages["node_modules/@agentclientprotocol/sdk"]?.version,
    topLevel.version,
  );
});
