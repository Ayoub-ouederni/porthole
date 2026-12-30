/** Compiles a contract that was just written, if this computer has Rust. */
import { execFile, type ExecFileOptions } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPOSITORY, type Written } from "./rust.ts";

export type Compiled =
  | { state: "compiled"; wasm: Uint8Array }
  /** The compiler refuses the code. */
  | { state: "broken"; reason: string }
  /** Nobody tried, so nobody knows. */
  | { state: "not compiled"; reason: string };

const TARGET = "wasm32v1-none";
/** The one that the SDK of the contract asks for. */
const OLDEST_CLI = 30;
const TIMEOUT_MS = 10 * 60_000;
/** Enough of the compiler's words to see what is wrong. */
const LONGEST_REASON = 4_000;

/** `repository` is a copy of Porthole's, whose types the contract uses. */
export async function compile({ crate, files }: Written, repository: string, signal?: AbortSignal): Promise<Compiled> {
  const missing = await whatIsMissing();
  if (missing) return { state: "not compiled", reason: missing };
  const folder = await mkdtemp(join(tmpdir(), "porthole-"));
  try {
    for (const { path, text } of files) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), path === "Cargo.toml" ? withLocalTypes(text, repository) : text);
    }
    // The same versions as in the repository, which are the ones that were tried.
    await copyFile(join(repository, "Cargo.lock"), join(folder, "Cargo.lock"));
    await run("stellar", ["contract", "build", "--out-dir", folder], {
      cwd: folder,
      // The dependencies are compiled only once.
      env: { ...process.env, CARGO_TARGET_DIR: join(repository, "target", "connector"), CARGO_TERM_COLOR: "never" },
      ...(signal ? { signal } : {}),
    });
    const wasm = await readFile(join(folder, `${crate.replaceAll("-", "_")}.wasm`));
    return { state: "compiled", wasm: new Uint8Array(wasm) };
  } catch (error) {
    signal?.throwIfAborted();
    const lines = (error instanceof Error ? error.message : String(error)).split("\n");
    const start = lines.findIndex((line) => /^error(\[E\d+\])?:/.test(line));
    const reason = lines.slice(Math.max(start, 0)).join("\n").trim();
    // Without a network, the compiler cannot get what the contract depends on. That says nothing about the code.
    const isBroken = reason.includes(`could not compile \`${crate}\``);
    return { state: isBroken ? "broken" : "not compiled", reason: reason.slice(0, LONGEST_REASON) };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Takes Porthole's types from this copy of the repository, so that nothing of it is downloaded. */
function withLocalTypes(manifest: string, repository: string): string {
  return manifest.replace(`git = "${REPOSITORY}"`, () => `path = ${JSON.stringify(join(repository, "crates", "types"))}`);
}

async function whatIsMissing(): Promise<string | null> {
  try {
    await run("cargo", ["--version"]);
  } catch {
    return "Rust is not installed on this computer. https://rustup.rs installs it.";
  }
  try {
    await access((await run("rustc", ["--print", "target-libdir", "--target", TARGET])).trim());
  } catch {
    return `Rust cannot compile for Stellar yet. This adds it: rustup target add ${TARGET}`;
  }
  try {
    const version = /^stellar (\d+)\./m.exec(await run("stellar", ["--version"]));
    if (Number(version?.[1]) >= OLDEST_CLI) return null;
  } catch {
    // Said below.
  }
  return (
    `Stellar's command line, version ${OLDEST_CLI} or newer, is not installed. ` +
    "https://developers.stellar.org/docs/tools/cli tells how to install it."
  );
}

function run(command: string, args: string[], options: ExecFileOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: TIMEOUT_MS, maxBuffer: 1 << 26, ...options, encoding: "utf8" }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr || error.message)) : resolve(stdout),
    );
  });
}
