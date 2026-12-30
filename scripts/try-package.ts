/**
 * Packs `packages/kit` as npm would, installs it in an empty folder and runs every example of its
 * README there. Publishes nothing.
 *
 *     npm run package
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { root } from "./common.ts";

const run = promisify(execFile);
const kit = fileURLToPath(new URL("packages/kit/", root));
const folder = await mkdtemp(join(tmpdir(), "porthole-package-"));
try {
  const { stdout } = await run("npm", ["pack", "--json", "--pack-destination", folder], { cwd: kit });
  // What the build says stands in front of npm's list.
  const packed = JSON.parse(stdout.slice(stdout.search(/^[[{]/m))) as unknown;
  const [{ filename, size, files }] = Object.values(packed as object) as [{ filename: string; size: number; files: unknown[] }];
  console.log(`${filename}: ${files.length} files, ${(size / 1e6).toFixed(1)} MB`);

  const project = join(folder, "project");
  await mkdir(project);
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "stranger", private: true, type: "module" }));
  await run("npm", ["install", "--no-audit", "--no-fund", join(folder, filename), "typescript", "@types/node"], { cwd: project });
  const readme = await readFile(join(kit, "README.md"), "utf8");
  const examples = [...readme.matchAll(/^## (.+)$(?:(?!^## )[^])*?^```ts\n([^]*?)^```$/gm)].map(([, title, code]) => ({ title: title!, code: code! }));
  for (const [index, { code }] of examples.entries()) await writeFile(join(project, `example${index}.ts`), code);
  const strict = ["--strict", "--noEmit", "--module", "nodenext", "--target", "es2024", "--types", "node", "--skipLibCheck"];
  await run("npx", ["tsc", ...strict, ...examples.map((_, index) => `example${index}.ts`)], { cwd: project });
  console.log(`The types of ${examples.length} examples fit.`);

  const outputs = await Promise.all(examples.map((_, index) => run(process.execPath, [`example${index}.ts`], { cwd: project })));
  examples.forEach(({ title }, index) => console.log(`\n${title}\n${outputs[index]!.stdout.trim()}`));
} catch (error) {
  const { stdout, stderr } = error as { stdout?: string; stderr?: string };
  console.error(stdout || stderr || error);
  process.exitCode = 1;
} finally {
  await rm(folder, { recursive: true, force: true });
}
