import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { interpreterRoots, PythonRunError, runnerEnvironment, sandboxed, spawnRunner } from "@/lib/python/execute";
import { pythonInterpreter, pythonRuntimePaths, requirePythonInterpreter } from "@/lib/python/runtime";

// Text transforms with Python, for the agent's PythonEdit tool: a file's text
// goes in as the variable `text`, the code changes it, and the new text comes
// back to the caller, which writes it the way Edit does (permissions, undo,
// manual review, shared suggestions). The code never sees the file itself:
// it runs in an empty scratch folder, in the same sandbox as RunPython
// (macOS: no network, no writes outside the scratch folder, no reads in the
// home folder except the runtime), and draws nothing that is kept.

export const DEFAULT_TRANSFORM_TIMEOUT_MS = 60_000;
export const MAX_TRANSFORM_TIMEOUT_MS = 300_000;
const MAX_STDOUT_CHARS = 20_000;

export type PythonTransformError = { type: string; message: string; traceback: string };
export type PythonTransformResult =
  | { ok: true; text: string; stdout: string; python: string }
  | { ok: false; error: PythonTransformError; stdout: string; python: string };

const WRAPPER = String.raw`
import contextlib, io, json, linecache, sys, traceback

request_path = sys.argv[1]
with open(request_path, encoding="utf-8") as handle:
    request = json.load(handle)
with open(request["input"], encoding="utf-8", newline="") as handle:
    text = handle.read()
code = request["code"]
linecache.cache["<code>"] = (len(code), None, code.splitlines(True), "<code>")
captured = io.StringIO()
result = {"ok": False, "stdout": "", "error": None, "python": sys.version.split()[0]}

def describe(error):
    frames = error.__traceback__
    while frames is not None and frames.tb_frame.f_code.co_filename != "<code>":
        frames = frames.tb_next
    return {"type": type(error).__name__, "message": str(error), "traceback": "".join(traceback.format_exception(type(error), error, frames))}

try:
    compiled = compile(code, "<code>", "exec")
    namespace = {"__name__": "__main__", "text": text}
    with contextlib.redirect_stdout(captured):
        exec(compiled, namespace)
    new_text = namespace.get("text")
    if not isinstance(new_text, str):
        result["error"] = {"type": "TypeError", "message": "text must be a str when the code ends, not " + type(new_text).__name__, "traceback": ""}
    else:
        with open(request["output"], "w", encoding="utf-8", newline="") as handle:
            handle.write(new_text)
        result["ok"] = True
except BaseException as error:
    result["error"] = describe(error)
result["stdout"] = captured.getvalue()[-${MAX_STDOUT_CHARS}:]
with open(request["result"], "w", encoding="utf-8") as handle:
    json.dump(result, handle)
`;

/** Runs `code` on `text` (as the variable `text`) and returns what `text` holds at the end. */
export async function runPythonTransform({ text, code, timeoutMs = DEFAULT_TRANSFORM_TIMEOUT_MS, signal }: {
  text: string;
  code: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<PythonTransformResult> {
  const interpreter = pythonInterpreter() ?? await requirePythonInterpreter(signal);
  const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "libera-python-edit-")));
  try {
    const temporary = path.join(scratch, "tmp");
    await mkdir(temporary);
    const files = {
      wrapper: path.join(scratch, "transform.py"),
      request: path.join(scratch, "request.json"),
      input: path.join(scratch, "input.txt"),
      output: path.join(scratch, "output.txt"),
      result: path.join(scratch, "result.json"),
    };
    await writeFile(files.wrapper, WRAPPER, "utf8");
    await writeFile(files.input, text, "utf8");
    await writeFile(files.request, JSON.stringify({ input: files.input, output: files.output, result: files.result, code }), "utf8");

    const runtime = pythonRuntimePaths();
    await mkdir(runtime.cache, { recursive: true }).catch(() => undefined);
    const { command, args } = await sandboxed(interpreter, [files.wrapper, files.request], {
      writable: [scratch, runtime.cache],
      readable: [runtime.directory, ...await interpreterRoots(interpreter)],
    });
    const { timedOut, stderr, exitCode, exitSignal } = await spawnRunner(command, args, {
      cwd: scratch,
      env: runnerEnvironment(temporary, runtime.cache),
      timeoutMs: Math.min(Math.max(timeoutMs, 1_000), MAX_TRANSFORM_TIMEOUT_MS),
      signal,
    });
    if (signal?.aborted) throw new PythonRunError("Stopped.");
    if (timedOut) throw new PythonRunError(`The code hit its time limit (${Math.round(Math.min(timeoutMs, MAX_TRANSFORM_TIMEOUT_MS) / 1000)} seconds). Nothing was written. Make it faster, or allow more time.`);
    let result: { ok: boolean; stdout: string; error: PythonTransformError | null; python: string };
    try { result = JSON.parse(await readFile(files.result, "utf8")); }
    catch {
      throw new PythonRunError(`Python stopped unexpectedly (${exitSignal ? `signal ${exitSignal}` : `exit code ${exitCode ?? "unknown"}`}).${stderr.trim() ? `\n${stderr.trim().split("\n").slice(-8).join("\n")}` : ""}`);
    }
    if (!result.ok) {
      return { ok: false, error: result.error ?? { type: "Error", message: "The code did not finish.", traceback: "" }, stdout: result.stdout, python: result.python };
    }
    return { ok: true, text: await readFile(files.output, "utf8"), stdout: result.stdout, python: result.python };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
