#!/usr/bin/env node
/**
 * Porthole for programs that speak the Model Context Protocol, such as Claude Code. `.mcp.json` at
 * the root of the repository starts it, with Node and nothing else. It holds no key.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { lies } from "../../kit/src/tamper.ts";
import { ask, check } from "./answers.ts";
import { Context } from "./context.ts";
import { contract } from "./contract.ts";
import { failed, type Result } from "./result.ts";
import { preparePayment, safeAccount } from "./safe.ts";

const INSTRUCTIONS = `Porthole lets Stellar ask contracts on Ethereum. A contract on Stellar's test network runs the Ethereum contract's own code on state that Ethereum's validators signed, and this connector repeats that on the user's computer. So its answers come with a proof, unlike those of an ordinary Ethereum server.

- If a tool refuses, say so with the name of the refusal. Never fill the gap with a number from memory, a website or an Ethereum server.
- Never guess an address. Take it from the user or from a source that you can name. These are known on Ethereum mainnet:
  USDC 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 (6 decimals)
  BUIDL, BlackRock's fund 0x7712c34205737192402172409a8F7ccef8aA2AEc (6 decimals, one token is one dollar)
  Chainlink's price of ether in dollars 0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419, latestRoundData()(uint80,int256,uint256,uint256,uint80), the price is value 1 with 8 decimals
- Tell the user the block and where the proof was saved.
- Answers are 13 to 20 minutes old, because Ethereum needs that long to make a block final.
- On Stellar, all of this is on the test network.`;

const network = z
  .enum(["mainnet", "sepolia"])
  .default("mainnet")
  .describe("The Ethereum network: mainnet is Ethereum itself, sepolia its test network");
const functionText = z
  .string()
  .describe(
    "The function with its argument types and its return types, like balanceOf(address)(uint256) or totalSupply()(uint256). " +
      "The contract returns only bytes, so take the types from its source or its documentation: with others, the bytes can mean something else",
  );
const safe = z.string().describe("Address of the Safe on Ethereum, 0x and 40 digits");

const answer = {
  network: z.string(),
  contract: z.string(),
  outcome: z.enum(["returned", "reverted", "broke off"]).describe("What the Ethereum contract did"),
  values: z.array(z.string()).describe("The returned values, exact and without decimals"),
  data: z.string().optional().describe("What was returned, if no return types were given"),
  reason: z.string().optional().describe("Why the Ethereum contract reverted"),
  block: z.number(),
  block_time: z.string(),
  signers: z.number().describe("How many of 512 validators signed the block"),
  validators: z.enum(["confirmed", "not compared"]).describe("Whether Ethereum's servers name the same validators"),
};

const notes = z.array(z.string()).describe("What the user should know about this");

/** Opened when it is first needed, so that a session that asks nothing loads nothing. */
let opened: Promise<Context> | undefined;

async function using(run: (context: Context) => Promise<Result>): Promise<Result> {
  try {
    return await run(await (opened ??= Context.open(process.env)));
  } catch (error) {
    console.error(error);
    return failed(error);
  }
}

function createServer(): McpServer {
  const server = new McpServer({ name: "porthole", title: "Porthole", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "ask_ethereum",
    {
      title: "Ask an Ethereum contract",
      description:
        "Reads any public function of any contract on Ethereum, with proof: balances, sizes of funds, prices, owners. " +
        "Gives the answer, the block, and a file with the proof. Refuses by name if a check fails. " +
        "Nothing on Ethereum changes: a function that would change something is only tried.",
      inputSchema: z.object({
        contract: z.string().describe("Address of the contract on Ethereum, 0x and 40 digits"),
        function: functionText,
        args: z
          .array(z.string())
          .default([])
          .describe('One text for each argument. Numbers without decimals: "1500000". Lists like "[1, 2]", tuples like "(1, true)"'),
        network,
        amount: z
          .object({
            decimals: z.number().int().min(0).max(77).describe("What the contract's decimals()(uint8) says"),
            position: z.number().int().min(0).default(0).describe("Which returned value it is, counted from 0"),
          })
          .optional()
          .describe("If a returned value is an amount: also gives it with its decimal point"),
      }),
      outputSchema: z.object({
        notes,
        ...answer,
        amount: z.string().optional(),
        porthole: z.string().describe("The contract on Stellar that answered"),
        proof_file: z.string().nullable(),
        recorded_at: z.string().nullable().describe("When the data was recorded, or null if it is live"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ amount, ...question }) => using((context) => ask(context, question, amount)),
  );

  server.registerTool(
    "check_proof",
    {
      title: "Check a proof again",
      description:
        "Lets Porthole's contract answer again from a proof file alone, on this computer. " +
        "Can also falsify the evidence first, to show that the contract notices and what it calls the refusal.",
      inputSchema: z.object({
        file: z.string().describe("Path of the file that ask_ethereum or safe_account wrote"),
        falsify: z
          .enum(["all", ...lies.map(({ id }) => id)])
          .optional()
          .describe(`What to falsify. ${lies.map(({ id, title }) => `${id}: ${title.toLowerCase()}`).join("; ")}`),
      }),
      outputSchema: z.object({
        notes,
        ...answer,
        holds: z.boolean().describe("False if no server could confirm that Ethereum's validators signed this"),
        question: z.string(),
        falsified: z.array(
          z.object({
            lie: z.string(),
            what: z.string(),
            refused_as: z.string().nullable().describe("Name of the refusal, or null if the lie had no effect"),
            reason: z.string().nullable(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ file, falsify }) => using((context) => check(context, file, falsify)),
  );

  server.registerTool(
    "write_stellar_contract",
    {
      title: "Write a Stellar contract that asks Ethereum",
      description:
        "Writes the Rust code of a Stellar contract that asks one question to Ethereum through Porthole, and compiles it if " +
        "Rust and the Stellar CLI are installed. Ask the same question with ask_ethereum first, to see that it has an answer. " +
        "Changes nothing in the user's project: put the files where they belong.",
      inputSchema: z.object({
        contract: z.string().describe("Address of the contract on Ethereum, or $name to make it a parameter"),
        function: functionText,
        args: z
          .array(z.string())
          .default([])
          .describe('One text for each argument: a value that is always the same, or "$holder" to make it a parameter called holder'),
        network,
        name: z.string().optional().describe("Name of the new function, in small letters. By default like the one on Ethereum"),
      }),
      outputSchema: z.object({
        notes,
        state: z.enum(["compiled", "not compiled"]),
        reason: z.string().nullable().describe("Why it was not compiled"),
        wasm_bytes: z.number().nullable(),
        function: z.string(),
        returns: z.string(),
        files: z.array(z.object({ path: z.string(), text: z.string() })),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (wish, { mcpReq }) =>
      using(async (context) => {
        const token = mcpReq._meta?.progressToken;
        let progress = 0;
        // The first time takes minutes, and some programs give up on a tool that is silent.
        const timer = setInterval(() => {
          if (token === undefined) return;
          const params = { progressToken: token, progress: ++progress, message: "Compiling" };
          mcpReq.notify({ method: "notifications/progress", params }).catch(() => undefined);
        }, 5_000);
        try {
          return await contract(context, wish, mcpReq.signal);
        } finally {
          clearInterval(timer);
        }
      }),
  );

  server.registerTool(
    "safe_account",
    {
      title: "The Stellar account of a Safe",
      description:
        "Every Safe on Ethereum has an account on Stellar that obeys its owners. Gives its address and balance, " +
        "and the Safe's owners and how many of them must sign, both with proof.",
      inputSchema: z.object({ safe, network }),
      outputSchema: z.object({
        notes,
        safe: z.string(),
        network: z.string(),
        account: z.string().describe("Address on Stellar"),
        owners: z.array(z.string()),
        threshold: z.number().describe("How many owners must sign"),
        block: z.number(),
        is_open: z.boolean().describe("Whether the account can pay already. It can always be paid"),
        balance_xlm: z.string().nullable(),
        proof_files: z.array(z.string().nullable()),
        page: z.string().describe("Where a person can see it, open it and pay"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (name) => using((context) => safeAccount(context, name)),
  );

  server.registerTool(
    "prepare_safe_payment",
    {
      title: "Prepare a payment from a Safe",
      description:
        "Prepares a payment in XLM from the Stellar account of a Safe: what the owners approve, the message they sign, and a " +
        "link to a page where they sign and send it. Signs nothing and sends nothing. Take payee and amount from the user.",
      inputSchema: z.object({
        safe,
        network,
        to: z.string().describe("Address on Stellar that gets the money, starting with G or C"),
        amount: z.string().describe("In XLM, like 25 or 0.5"),
      }),
      outputSchema: z.object({
        notes,
        safe: z.string(),
        network: z.string(),
        account: z.string(),
        to: z.string(),
        amount_xlm: z.string(),
        actions: z.array(z.string()).describe("What the owners approve, in the words of the account's contract"),
        owners: z.array(z.string()),
        threshold: z.number(),
        good_until: z.string(),
        message_hash: z.string().describe("What the wallets show"),
        signed_hash: z.string(),
        approval: z.unknown().describe("The approval as typed data (EIP-712), with the sentence in it"),
        safe_message: z.unknown().describe("What each owner signs: the Safe's wrapping of the approval, for eth_signTypedData_v4"),
        proof_files: z.array(z.string().nullable()).describe("Proofs of the owners and of the threshold"),
        page: z.string().describe("Where the owners sign and send"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ to, amount, ...name }) => using((context) => preparePayment(context, name, to, amount)),
  );

  return server;
}

serveStdio(createServer);
