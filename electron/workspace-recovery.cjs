const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");

function localWorkspaceRecoveryRoot(userDataRoot, stateRoot) {
  return path.join(userDataRoot, "workspace-recovery", createHash("sha256").update(stateRoot).digest("hex"));
}

function parseWorkspaceRecovery(body) {
  if (typeof body !== "string") throw new Error("Invalid workspace checkpoint.");
  const value = JSON.parse(body);
  if (value?.version !== 1 || !Number.isFinite(value.updatedAt) || !Array.isArray(value.workspaces)) {
    throw new Error("Invalid workspace checkpoint.");
  }
  return value;
}

const recoveryToken = (snapshot) => JSON.stringify({ ...snapshot, updatedAt: 0 });

// A separate journal avoids racing the Next server's queued metadata writes.
// The server validates and reads whichever snapshot is newer at next sign-in.
function writeWorkspaceRecovery(adminRoot, body, canonicalRoot = adminRoot) {
  const value = parseWorkspaceRecovery(body);
  const target = path.join(adminRoot, ".libera-workspaces-recovery.json");
  try {
    const existing = JSON.parse(fs.readFileSync(target, "utf8"));
    if (recoveryToken(existing) === recoveryToken(value)) {
      // A newer normal save may have superseded this old recovery snapshot.
      // Returning to its contents still needs a fresh timestamp in that case.
      try {
        const disk = JSON.parse(fs.readFileSync(path.join(canonicalRoot, ".libera-workspaces.json"), "utf8"));
        if (disk.updatedAt <= existing.updatedAt || recoveryToken(disk) === recoveryToken(value)) return;
      } catch (error) { if (error.code === "ENOENT") return; if (error.code) throw error; }
    }
  } catch (error) { if (error.code && error.code !== "ENOENT") throw error; }
  fs.mkdirSync(adminRoot, { recursive: true });
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, target);
}

async function performWorkspaceRecoveryWrite(adminRoot, body, canonicalRoot = adminRoot) {
  const value = parseWorkspaceRecovery(body);
  const target = path.join(adminRoot, ".libera-workspaces-recovery.json");
  try {
    const existing = JSON.parse(await fsp.readFile(target, "utf8"));
    if (recoveryToken(existing) === recoveryToken(value)) {
      try {
        const disk = JSON.parse(await fsp.readFile(path.join(canonicalRoot, ".libera-workspaces.json"), "utf8"));
        if (disk.updatedAt <= existing.updatedAt || recoveryToken(disk) === recoveryToken(value)) return;
      } catch (error) { if (error.code === "ENOENT") return; if (error.code) throw error; }
    }
  } catch (error) { if (error.code && error.code !== "ENOENT") throw error; }
  await fsp.mkdir(adminRoot, { recursive: true });
  const temporary = `${target}.tmp`;
  await fsp.writeFile(temporary, body, { encoding: "utf8", mode: 0o600 });
  await fsp.rename(temporary, target);
}

// Coalesce concurrent async recovery writes per directory so temp files never
// collide and rapid updates only write the latest snapshot.
const pendingWrites = new Map();

function writeWorkspaceRecoveryAsync(adminRoot, body, canonicalRoot = adminRoot) {
  // Validate immediately so malformed snapshots reject without waiting for the queue.
  parseWorkspaceRecovery(body);
  let state = pendingWrites.get(adminRoot);
  if (!state) {
    state = { running: null, next: null };
    pendingWrites.set(adminRoot, state);
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    if (state.next) {
      state.next.body = body;
      state.next.canonicalRoot = canonicalRoot;
      state.next.waiters.push(waiter);
    } else {
      state.next = { body, canonicalRoot, waiters: [waiter] };
    }
    if (!state.running) {
      state.running = (async () => {
        while (state.next) {
          const batch = state.next;
          state.next = null;
          try {
            await performWorkspaceRecoveryWrite(adminRoot, batch.body, batch.canonicalRoot);
            for (const entry of batch.waiters) entry.resolve();
          } catch (error) {
            for (const entry of batch.waiters) entry.reject(error);
          }
        }
      })().finally(() => {
        state.running = null;
        if (!state.next && pendingWrites.get(adminRoot) === state) pendingWrites.delete(adminRoot);
      });
    }
  });
}

async function flushWorkspaceRecovery(adminRoot) {
  const state = pendingWrites.get(adminRoot);
  if (state?.running) await state.running.catch(() => undefined);
}

module.exports = {
  writeWorkspaceRecovery,
  writeWorkspaceRecoveryAsync,
  flushWorkspaceRecovery,
  localWorkspaceRecoveryRoot,
};
