/** Gives the code of a Stellar contract that asks a question, after the compiler has seen it. */
import { Refusal } from "../../kit/src/errors.ts";
import { compile } from "./compile.ts";
import { repository, type Context } from "./context.ts";
import { result, type Result } from "./result.ts";
import { writeContract, type ContractWish } from "./rust.ts";

export async function contract(context: Context, wish: Omit<ContractWish, "porthole">, signal: AbortSignal): Promise<Result> {
  const written = writeContract({ ...wish, porthole: context.demo.deployments.chains[wish.network].porthole });
  const compiled = await compile(written, repository, signal);
  if (compiled.state === "broken") throw new Refusal("DoesNotCompile", `The compiler refuses the code, which is a mistake in Porthole:\n${compiled.reason}`);
  const isCompiled = compiled.state === "compiled";
  return result(
    [
      isCompiled ? `Compiled for Stellar: ${compiled.wasm.length} bytes.` : `Not compiled, so nobody knows yet whether it compiles. ${compiled.reason}`,
      `\`${written.name}\` returns ${written.returns}.`,
    ],
    [
      !written.isDecoded && "The types of the answer have no counterpart on Stellar, so the contract returns the bytes as Ethereum's ABI encodes them.",
      "Whoever calls it adds `updates`, `block` and `proof`. scripts/example.ts in Porthole's repository shows how to get them.",
      "The dependency porthole-types comes from Porthole's repository on GitHub.",
    ],
    {
      state: compiled.state,
      reason: isCompiled ? null : compiled.reason,
      wasm_bytes: isCompiled ? compiled.wasm.length : null,
      function: written.name,
      returns: written.returns,
      files: written.files,
    },
    written.files.map(({ path, text }) => `\n${path}\n\`\`\`${path.endsWith(".rs") ? "rust" : "toml"}\n${text}\`\`\``),
  );
}
