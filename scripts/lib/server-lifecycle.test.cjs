const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  waitForServer,
  resolveNextServerLaunch,
  sendServerEnvUpdate,
  writeSafeStreamLine,
  createServerOutputCollector,
} = require("../../electron/server-lifecycle.cjs");

const REPO_ROOT = path.resolve(__dirname, "../..");
const RUNNER_PATH = path.join(REPO_ROOT, "electron", "standalone-server-runner.cjs");

test("standalone server launch uses Electron in Node mode with IPC instead of running in-process", () => {
  const standaloneServer = path.join("/app", ".next", "standalone", "server.js");
  const launch = resolveNextServerLaunch({
    appRoot: "/app",
    mode: "start",
    port: 43210,
    useStandalone: true,
    standaloneServer,
    runnerPath: RUNNER_PATH,
    nextBin: "/app/node_modules/next/dist/bin/next",
    nodeExecutable: "node",
    electronExecutable: "/app/Libera Editor.exe",
    env: { PORT: "43210" },
    platform: "win32",
  });

  assert.equal(launch.command, "/app/Libera Editor.exe");
  assert.deepEqual(launch.args, [RUNNER_PATH, standaloneServer]);
  assert.equal(launch.options.cwd, path.dirname(standaloneServer));
  assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(launch.options.env.PORT, "43210");
  assert.equal(launch.options.detached, false);
  assert.equal(launch.options.windowsHide, true);
  assert.deepEqual(launch.options.stdio, ["ignore", "pipe", "pipe", "ipc"]);
});

test("standalone server launch detaches process group on POSIX platforms", () => {
  const standaloneServer = path.join("/app", ".next", "standalone", "server.js");
  const launch = resolveNextServerLaunch({
    appRoot: "/app",
    mode: "start",
    port: 43210,
    useStandalone: true,
    standaloneServer,
    runnerPath: RUNNER_PATH,
    nextBin: "/app/node_modules/next/dist/bin/next",
    nodeExecutable: "node",
    electronExecutable: "/Applications/Libera.app/Contents/MacOS/Libera",
    env: { PORT: "43210" },
    platform: "darwin",
  });

  assert.equal(launch.options.detached, true);
  assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, "1");
});

test("dev mode launch keeps spawning Next CLI with node", () => {
  const launch = resolveNextServerLaunch({
    appRoot: "/app",
    mode: "dev",
    port: 43210,
    useStandalone: false,
    standaloneServer: "/app/.next/standalone/server.js",
    runnerPath: RUNNER_PATH,
    nextBin: "/app/node_modules/next/dist/bin/next",
    nodeExecutable: "/usr/local/bin/node",
    electronExecutable: "/app/electron",
    env: { PORT: "43210" },
    platform: "darwin",
  });

  assert.equal(launch.command, "/usr/local/bin/node");
  assert.deepEqual(launch.args, [
    "/app/node_modules/next/dist/bin/next",
    "dev",
    "--webpack",
    "-H",
    "127.0.0.1",
    "-p",
    "43210",
  ]);
  assert.equal(launch.options.cwd, "/app");
  assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.deepEqual(launch.options.stdio, ["ignore", "pipe", "pipe"]);
});

test("electron/main.cjs never loads the standalone Next.js server in-process", () => {
  const mainSource = readFileSync(path.join(REPO_ROOT, "electron", "main.cjs"), "utf8");
  assert.ok(!/require\(\s*standaloneServer\s*\)/.test(mainSource), "standalone server must run out-of-process");
  assert.match(mainSource, /resolveNextServerLaunch\(/);
  assert.match(mainSource, /standalone-server-runner\.cjs/);
});

test("standalone-server-runner forwards IPC env updates and exits cleanly on parent disconnect", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "libera-runner-test-"));
  const mockServer = path.join(tempDir, "mock-server.cjs");
  writeFileSync(
    mockServer,
    `
const timer = setInterval(() => {}, 1000);
process.on("message", (msg) => {
  if (msg && msg.type === "read-env") {
    process.send({ type: "env-value", value: process.env[msg.key] ?? null });
  }
});
process.send({ type: "ready" });
process.on("exit", () => clearInterval(timer));
`,
  );

  try {
    const child = spawn(process.execPath, [RUNNER_PATH, mockServer], {
      cwd: tempDir,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });

    await new Promise((resolve, reject) => {
      const onMsg = (msg) => {
        if (msg?.type === "ready") {
          child.off("message", onMsg);
          resolve();
        }
      };
      child.on("message", onMsg);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Runner exited early (${code})`)));
    });

    assert.equal(sendServerEnvUpdate(child, "LIBERA_COLLAB_HOST_URL", "http://127.0.0.1:45678"), true);

    const updated = await new Promise((resolve, reject) => {
      const onMsg = (msg) => {
        if (msg?.type === "env-value") {
          child.off("message", onMsg);
          resolve(msg.value);
        }
      };
      child.on("message", onMsg);
      child.once("error", reject);
      child.send({ type: "read-env", key: "LIBERA_COLLAB_HOST_URL" });
    });
    assert.equal(updated, "http://127.0.0.1:45678");

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Runner did not exit after parent disconnect"));
      }, 5000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.disconnect();
    });
    assert.equal(exitCode, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("sendServerEnvUpdate returns false when child is absent or disconnected", () => {
  assert.equal(sendServerEnvUpdate(null, "K", "V"), false);
  assert.equal(sendServerEnvUpdate({ connected: false, send() {} }, "K", "V"), false);
});

test("createServerOutputCollector splits chunks, bounds stderr tail, and isolates throwing writers", () => {
  const out = [];
  const err = [];
  const collector = createServerOutputCollector({
    prefix: "[next]",
    maxStderrLines: 2,
    maxLineLength: 10,
    writeStdout: (line) => {
      out.push(line);
      if (out.length === 1) throw new Error("writer failed");
    },
    writeStderr: (line) => err.push(line),
  });

  collector.pushStdout("hel");
  collector.pushStdout("lo\r\nworld\npartial");
  collector.pushStderr("first error\nsecond error line is long\nthird");

  assert.deepEqual(out, ["[next] hello", "[next] world"]);
  assert.deepEqual(err, ["[next] first error", "[next] second error line is long"]);
  assert.equal(collector.getRecentStderr(), "second er…\nthird");

  collector.flush();
  assert.deepEqual(out, ["[next] hello", "[next] world", "[next] partial"]);
  assert.deepEqual(err, ["[next] first error", "[next] second error line is long", "[next] third"]);
  assert.equal(collector.getRecentStderr(), "second er…\nthird");
});

test("writeSafeStreamLine guards sync throws and async broken-pipe errors", () => {
  assert.equal(writeSafeStreamLine(null, "line"), false);
  assert.equal(writeSafeStreamLine({ destroyed: true, writable: true, write() {} }, "line"), false);

  const throwingStream = {
    destroyed: false,
    writable: true,
    write() { throw new Error("EPIPE"); },
  };
  assert.equal(writeSafeStreamLine(throwingStream, "line"), false);

  const asyncBrokenStream = new EventEmitter();
  asyncBrokenStream.destroyed = false;
  asyncBrokenStream.writable = true;
  const written = [];
  asyncBrokenStream.write = (text) => {
    written.push(text);
    asyncBrokenStream.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  };
  assert.equal(writeSafeStreamLine(asyncBrokenStream, "[next] ok"), true);
  assert.deepEqual(written, ["[next] ok\n"]);
});

test("waitForServer includes recent stderr output when the server child exits early", async (context) => {
  const server = http.createServer(() => {});
  context.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  const child = spawn(
    process.execPath,
    ["-e", "console.error('EADDRINUSE: bind failed'); process.exit(42);"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  context.after(() => child.kill());

  const collector = createServerOutputCollector();
  child.stderr.on("data", (chunk) => collector.pushStderr(chunk));

  await assert.rejects(
    waitForServer(url, {
      child,
      timeoutMs: 5_000,
      getRecentStderr: () => collector.getRecentStderr(),
    }),
    /exited.*42[\s\S]*EADDRINUSE: bind failed/,
  );
});
