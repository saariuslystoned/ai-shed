import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { appendEvent, createTranscript, loadSession, saveSession } from "../shed/sessions.mjs";

test("overlapping session saves cannot let an older snapshot replace a newer one", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "session-race-"));
  const id = "11111111-2222-4333-8444-555555555555";
  const transcript = createTranscript({ prompt: "base" });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let firstWriteEntered = false;
  let firstWriteFinished = false;
  let secondWriteSawFirstFinished = false;
  const io = {
    async writeFile(target, data, options) {
      const newer = String(data).includes("NEWER_EVENT");
      if (!newer) {
        firstWriteEntered = true;
        await gate;
        await writeFile(target, data, options);
        firstWriteFinished = true;
        return;
      }
      secondWriteSawFirstFinished = firstWriteFinished;
      await writeFile(target, data, options);
    },
  };
  const firstSave = saveSession(dir, id, { transcript }, io);
  for (let i = 0; i < 20 && !firstWriteEntered; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firstWriteEntered, true);
  appendEvent(transcript, { type: "text_delta", text: "NEWER_EVENT" });
  const secondSave = saveSession(dir, id, { transcript }, io);
  for (let i = 0; i < 20 && !secondWriteSawFirstFinished && firstWriteFinished === false; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  release();
  await Promise.all([firstSave, secondSave]);
  assert.equal(secondWriteSawFirstFinished, true);
  const stored = await loadSession(dir, id);
  assert.match(JSON.stringify(stored), /NEWER_EVENT/);
  assert.equal((await readdir(dir)).some((name) => name.endsWith(".tmp")), false);
});
