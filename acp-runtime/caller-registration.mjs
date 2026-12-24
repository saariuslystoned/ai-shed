import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { createRemoteAuthenticator, parseTailnetCallers, TAILNET_CALLERS_ENV } from "./access-auth.mjs";
import { loadConfig } from "./owner-config.mjs";

const denied = () => { throw new Error("SHED_CALLER_REGISTRATION_INVALID"); };

// Activation is opt-in and bound to the configured local host and OS user.
export function registerCallers(env, { registration } = loadConfig(env)) {
  if (!registration) return;
  const owner = userInfo();
  if (hostname().split(".")[0].toLowerCase() !== registration.host.toLowerCase() || owner.username !== registration.user) denied();
  mergeRegistration(env, registration.directory, owner.uid, registration.labels);
}

export function mergeRegistration(env, directory, uid, labels) {
  const file = join(directory, "shed-callers.active");
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  let stage = "file";
  try {
    const parent = lstatSync(directory);
    if (realpathSync(directory) !== directory || !parent.isDirectory() || parent.uid !== uid ||
        (parent.mode & 0o7777) !== 0o700) denied();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let extra;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 ||
          (stat.mode & 0o7777) !== 0o400 || stat.size > labels.length * 125) denied();
      extra = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    const entries = extra.split(",");
    if (!labels.length || entries.length !== labels.length) denied();
    // File identities must exactly match the configured order. Separate the
    // activated labels from any existing callers with the original names.
    const activated = new Set(labels.map(label => `${label}-live`));
    extra = entries.map((entry, i) => {
      if (!/^[a-f0-9]{64}=/.test(entry) || entry.slice(65) !== labels[i]) denied();
      return `${entry}-live`;
    }).join(",");
    const existing = env[TAILNET_CALLERS_ENV];
    stage = "existing";
    const prior = parseTailnetCallers(existing);
    stage = "label";
    for (const label of prior.values()) {
      if (activated.has(label)) denied();
    }
    const merged = existing + "," + extra;
    stage = "digest";
    parseTailnetCallers(merged);
    stage = "scope";
    // Reuse the host's digest uniqueness and viewer/receipt scope checks.
    createRemoteAuthenticator({ env: { ...env, [TAILNET_CALLERS_ENV]: merged } });
    stage = "publish";
    env[TAILNET_CALLERS_ENV] = merged;
    if (env.AI_SHED_ACP_TAILNET_CALLERS !== undefined) env.AI_SHED_ACP_TAILNET_CALLERS = merged;
  } catch {
    throw new Error("SHED_CALLER_REGISTRATION_INVALID:" + stage);
  }
}
