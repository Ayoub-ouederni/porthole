/** Compiles `packages/kit` for npm. `npm pack` and `npm publish` run it; `npm run package` tries the result. */
import { execFileSync } from "node:child_process";
import { cp, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { root } from "./common.ts";

const kit = new URL("packages/kit/", root);
const versions = async (folder: URL): Promise<Record<string, string>> =>
  JSON.parse(await readFile(new URL("package.json", folder), "utf8")).dependencies;
const tried = await versions(root);
for (const [name, range] of Object.entries(await versions(kit))) {
  if (range !== `^${tried[name]}`) throw new Error(`${name} is tried in version ${tried[name]}, but the package asks for ${range}`);
}
await rm(new URL("dist/", kit), { recursive: true, force: true });
execFileSync(process.execPath, [fileURLToPath(new URL("node_modules/typescript/bin/tsc", root)), "-p", fileURLToPath(kit)], { stdio: "inherit" });
await cp(new URL("wasm/stellar_host.wasm", root), new URL("dist/wasm/stellar_host.wasm", kit));
