// Runs Next.js's standalone server in a dedicated Node child process
// (spawned from Electron with ELECTRON_RUN_AS_NODE=1) so synchronous route
// work — filesystem stats/reads on cloud-synced folders, SQLite search
// indexing, crypto hashing, and lazy route compilation — never blocks
// Electron's main/UI message loop.
//
// Also accepts runtime env updates from the parent process over IPC (such as
// a restarted collaboration host moving to a new port) and exits cleanly if
// the parent Electron process disappears unexpectedly.
const serverEntry = process.argv[2];

if (!serverEntry) {
  console.error("Missing standalone server entry path.");
  process.exit(1);
}

if (typeof process.send === "function") {
  process.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    if (message.type !== "set-env" || typeof message.key !== "string") return;
    if (typeof message.value === "string") {
      process.env[message.key] = message.value;
    } else {
      delete process.env[message.key];
    }
  });

  // If the parent Electron process is forcefully terminated, exit instead of
  // leaving an orphaned server holding file handles or local ports.
  process.on("disconnect", () => {
    process.exit(0);
  });
}

require(serverEntry);
