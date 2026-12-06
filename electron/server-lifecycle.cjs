const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

function requestUrl(url, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { signal }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.once("error", reject);
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error("The server has not finished compiling the page."));
    });
  });
}

async function waitForServer(
  url,
  { child, timeoutMs = 90_000, requestTimeoutMs = 30_000, getRecentStderr } = {},
) {
  const controller = new AbortController();
  let failure;
  let lastResponse = "No HTTP response received.";
  const appendRecentOutput = (message) => {
    const recent = typeof getRecentStderr === "function" ? String(getRecentStderr() || "").trim() : "";
    return recent ? `${message}\n\nRecent server output:\n${recent}` : message;
  };
  const fail = (error) => {
    failure = error;
    controller.abort();
  };
  const onError = (error) => fail(new Error(appendRecentOutput(`Unable to launch Next.js: ${error.message}`)));
  const onExit = (code, signal) => fail(new Error(appendRecentOutput(`Next.js exited before it was ready (${signal ?? code}).`)));
  child?.once("error", onError);
  child?.once("exit", onExit);
  const timer = setTimeout(() => fail(new Error(appendRecentOutput(
    `The Next.js server did not start within ${timeoutMs / 1000} seconds at ${url}. ${lastResponse} Check the [next] output above.`,
  ))), timeoutMs);

  try {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      onExit(child.exitCode, child.signalCode);
    }
    while (!failure) {
      try {
        const status = await requestUrl(url, controller.signal, requestTimeoutMs);
        if (status >= 200 && status < 500) return;
        lastResponse = `Last HTTP status: ${status}.`;
      } catch (error) {
        if (failure) throw failure;
        lastResponse = error.message;
      }
      await delay(500, undefined, { signal: controller.signal });
    }
    throw failure;
  } catch (error) {
    throw failure ?? error;
  } finally {
    clearTimeout(timer);
    controller.abort();
    child?.removeListener("error", onError);
    child?.removeListener("exit", onExit);
  }
}

// POSIX callers spawn Next.js with detached:true so its CLI and server share
// a private process group. Keep checking that group even after the CLI exits.
async function stopProcessTree(child, { graceMs = 1_500 } = {}) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.once("error", () => { child.kill(); resolve(); });
      killer.once("exit", resolve);
    });
    return;
  }

  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      return false;
    }
  };
  if (!signalGroup("SIGTERM")) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!signalGroup(0)) return;
    await delay(50);
  }
  signalGroup("SIGKILL");
}

/**
 * Builds the child-process launch specification for the local Next.js server.
 * Packaged/standalone builds run in a dedicated Node child process via
 * Electron's `ELECTRON_RUN_AS_NODE=1` mode rather than `require()`-ing the
 * server into the main process, so synchronous file/SQLite/module work never
 * stalls Electron's UI message loop.
 */
function resolveNextServerLaunch({
  appRoot,
  mode,
  port,
  useStandalone,
  standaloneServer,
  runnerPath,
  nextBin,
  nodeExecutable,
  electronExecutable = process.execPath,
  env = process.env,
  platform = process.platform,
}) {
  const detached = platform !== "win32";
  if (useStandalone) {
    return {
      command: electronExecutable,
      args: [runnerPath, standaloneServer],
      options: {
        cwd: path.dirname(standaloneServer),
        env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        detached,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    };
  }

  const args = mode === "dev"
    ? [nextBin, "dev", "--webpack", "-H", "127.0.0.1", "-p", String(port)]
    : [nextBin, mode, "-H", "127.0.0.1", "-p", String(port)];
  return {
    command: nodeExecutable,
    args,
    options: {
      cwd: appRoot,
      env,
      detached,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  };
}

/** Pushes an updated environment variable to a spawned server over IPC when connected. */
function sendServerEnvUpdate(child, key, value) {
  if (!child || !child.connected || typeof child.send !== "function") return false;
  try {
    child.send({ type: "set-env", key, value });
    return true;
  } catch {
    return false;
  }
}

const guardedStreams = new WeakSet();

/** Writes a single line to a stdio stream without crashing on closed/broken GUI pipes. */
function writeSafeStreamLine(stream, line) {
  if (!stream || stream.destroyed || !stream.writable) return false;
  if (!guardedStreams.has(stream) && typeof stream.on === "function") {
    guardedStreams.add(stream);
    stream.on("error", () => {
      // Packaged Windows GUI builds or closed parent pipes can emit async EPIPE/EOF.
    });
  }
  try {
    stream.write(`${line}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Buffers line-split output from the Next.js child process, forwards lines to
 * configured writers, and keeps a bounded rolling tail of stderr lines for
 * startup/crash diagnostics when no console is attached.
 */
function createServerOutputCollector({
  prefix = "[next]",
  maxStderrLines = 20,
  maxLineLength = 500,
  writeStdout,
  writeStderr,
} = {}) {
  const stderrLines = [];
  let stdoutRemainder = "";
  let stderrRemainder = "";

  const clampLine = (line) => (
    line.length > maxLineLength ? `${line.slice(0, maxLineLength - 1)}…` : line
  );

  const recordStderr = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    stderrLines.push(clampLine(trimmed));
    while (stderrLines.length > maxStderrLines) stderrLines.shift();
  };

  const emit = (writer, line) => {
    if (!line || typeof writer !== "function") return;
    try {
      writer(prefix ? `${prefix} ${line}` : line);
    } catch {
      // Logging must never crash the server lifecycle handler.
    }
  };

  const drainChunk = (remainder, chunk, onLine) => {
    const combined = remainder + String(chunk ?? "");
    const parts = combined.split(/\r?\n/);
    const nextRemainder = parts.pop() ?? "";
    for (const part of parts) {
      if (part) onLine(part);
    }
    return nextRemainder;
  };

  return {
    pushStdout(chunk) {
      stdoutRemainder = drainChunk(stdoutRemainder, chunk, (line) => emit(writeStdout, line));
    },
    pushStderr(chunk) {
      stderrRemainder = drainChunk(stderrRemainder, chunk, (line) => {
        recordStderr(line);
        emit(writeStderr, line);
      });
    },
    flush() {
      if (stdoutRemainder) {
        emit(writeStdout, stdoutRemainder);
        stdoutRemainder = "";
      }
      if (stderrRemainder) {
        recordStderr(stderrRemainder);
        emit(writeStderr, stderrRemainder);
        stderrRemainder = "";
      }
    },
    getRecentStderr() {
      const trailing = stderrRemainder.trim();
      const lines = trailing
        ? [...stderrLines, clampLine(trailing)].slice(-maxStderrLines)
        : stderrLines;
      return lines.join("\n");
    },
  };
}

module.exports = {
  waitForServer,
  stopProcessTree,
  resolveNextServerLaunch,
  sendServerEnvUpdate,
  writeSafeStreamLine,
  createServerOutputCollector,
};
