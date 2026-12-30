/** The compiled connector on recorded data, spoken to in the protocol before and after July 2026. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { demoSafe, payees, questions } from "../../kit/src/questions.ts";
import { lies } from "../../kit/src/tamper.ts";
import { connect, eras } from "./client.ts";

const project = await mkdtemp(join(tmpdir(), "porthole-test-"));
after(() => rm(project, { recursive: true, force: true }));

const TOOLS = ["ask_ethereum", "check_proof", "write_stellar_contract", "safe_account", "prepare_safe_payment"];
const [usdc, buidl, price] = questions.map(({ contract, function: fn, args }) => ({ contract, function: fn, args }));

test("starts as .mcp.json says, from any folder of the repository", async () => {
  // Claude Code starts it in the folder where the person started Claude Code.
  for (const folder of ["../../..", "../../../examples/fund-size/src"]) {
    const porthole = await connect("modern", fileURLToPath(new URL(folder, import.meta.url)), { PORTHOLE_RECORDED: "1" }, true);
    const { tools } = await porthole.client.listTools();
    await porthole.client.close();
    assert.deepEqual(tools.map(({ name }) => name), TOOLS);
  }
});

for (const era of eras) {
  const porthole = await connect(era, project, { PORTHOLE_RECORDED: "1", PATH: "" });
  after(() => porthole.client.close());

  test(`${era}: says what it can do`, async () => {
    assert.equal(porthole.client.getProtocolEra(), era);
    const { tools } = await porthole.client.listTools();
    assert.deepEqual(tools.map(({ name }) => name), TOOLS);
    for (const { inputSchema, outputSchema, description } of tools) assert.ok(inputSchema && outputSchema && description);
    assert.match(porthole.client.getInstructions() ?? "", /Never guess an address/);
  });

  test(`${era}: answers with a proof, and refuses every lie by name`, async () => {
    const { data, text, isError } = await porthole.call("ask_ethereum", { ...buidl, amount: { decimals: 6 } });
    assert.ok(!isError, text);
    assert.deepEqual(data.values, ["158806032517549"]);
    assert.equal(data.amount, "158,806,032.517549");
    assert.equal(data.block, 26737232);
    assert.equal(data.signers, 505);
    // Claude Code shows the model only the data.
    assert.ok(data.notes.some((note: string) => note.startsWith("Recorded, not live")));
    assert.match(text, /158,806,032\.517549[^]*block 26737232[^]*Recorded, not live/);
    assert.ok(data.proof_file.startsWith(join(project, "porthole-proofs", "totalSupply-26737232-")));

    const checked = await porthole.call("check_proof", { file: data.proof_file, falsify: "all" });
    assert.ok(!checked.isError, checked.text);
    // The recording is enough for the contract. Who the validators are, only Ethereum's servers know.
    assert.equal(checked.data.holds, checked.data.validators === "confirmed");
    assert.equal(checked.text.startsWith("The proof holds"), checked.data.holds);
    assert.deepEqual(checked.data.values, data.values);
    assert.deepEqual(checked.data.falsified.map(({ refused_as }: { refused_as: string }) => refused_as), lies.map(({ refusals }) => refusals[0]));

    // A path as a person writes it, from the folder of the project.
    const [name] = (await readdir(join(project, "porthole-proofs"))).filter((name) => name.startsWith("totalSupply"));
    const one = await porthole.call("check_proof", { file: `porthole-proofs/${name}`, falsify: "signature" });
    assert.match(one.text, /refused as BadSignature/);
    assert.equal(await readFile(join(project, "porthole-proofs", ".gitignore"), "utf8"), "*\n");
  });

  test(`${era}: answers several questions at once`, async () => {
    const answers = await Promise.all([porthole.call("ask_ethereum", usdc!), porthole.call("ask_ethereum", { ...price, amount: { decimals: 8, position: 1 } })]);
    assert.deepEqual(answers[0]!.data.values, ["3700138269625985"]);
    assert.equal(answers[1]!.data.amount, "1,544.94514858");
  });

  test(`${era}: says that a Safe is recorded, not live`, async () => {
    const safe = { safe: demoSafe.address, network: "sepolia" };
    for (const [tool, more] of [["safe_account", {}], ["prepare_safe_payment", { to: payees[0]!.address, amount: "1.5" }]] as const) {
      const { data, text, isError } = await porthole.call(tool, { ...safe, ...more });
      assert.ok(!isError, text);
      assert.equal(data.threshold, 2);
      assert.ok(data.notes.some((note: string) => note.startsWith("Recorded, not live")));
    }
  });

  test(`${era}: refuses instead of guessing`, async () => {
    const refuses = async (name: string, args: Record<string, unknown>, expected: RegExp) => {
      const { text, isError } = await porthole.call(name, args);
      assert.ok(isError, text);
      assert.match(text, expected);
    };
    await refuses("ask_ethereum", { ...usdc, contract: usdc!.contract.replace("A0b", "A0c") }, /^Refused: BadQuestion\. .*typo/);
    await refuses("ask_ethereum", { ...usdc, args: [] }, /^Refused: BadQuestion\. .*takes 1 argument, not 0/);
    await refuses("ask_ethereum", { ...buidl, amount: { decimals: 6, position: 3 } }, /^Refused: BadQuestion/);
    await refuses("ask_ethereum", { ...buidl, function: "decimals()(uint8)" }, /^Failed, without an answer: This question was not recorded/);
    for (const type of ["bool", "bytes4", "uint8"]) {
      await refuses("ask_ethereum", { ...buidl, function: `totalSupply()(${type})` }, /^Refused: OtherReturnType/);
    }
    await refuses("prepare_safe_payment", { safe: usdc!.contract, to: "GABC", amount: "1" }, /^Refused: BadPayment\. "GABC"/);
    const payment = { safe: demoSafe.address, network: "sepolia", to: payees[0]!.address };
    await refuses("prepare_safe_payment", { ...payment, amount: "9".repeat(41) }, /^Refused: AmountTooLarge/);

    const { data } = await porthole.call("ask_ethereum", usdc!);
    const file = await readFile(data.proof_file, "utf8");
    const forged = join(project, `forged-${era}.json`);
    const { answer } = JSON.parse(file);
    const other = `${answer.data.slice(0, -1)}${answer.data.endsWith("1") ? "2" : "1"}`;
    await writeFile(forged, file.replace(answer.data, other));
    await refuses("check_proof", { file: forged }, /^Refused: AnswerChanged/);
    // Somebody who invents what the light client had proven, not only the answer.
    const { evidence } = JSON.parse(file);
    await writeFile(forged, JSON.stringify({ ...JSON.parse(file), evidence: { ...evidence, updates: [] } }));
    await refuses("check_proof", { file: forged }, /^Refused: UnreadableProof/);
    await writeFile(forged, "SECRET=1234");
    await refuses("check_proof", { file: forged }, /^Refused: UnreadableProof(?![^]*1234)/);
  });

  test(`${era}: says that nobody compiled the code, if there is no Rust`, async () => {
    const { data, text, isError } = await porthole.call("write_stellar_contract", { ...usdc, args: ["$holder"] });
    assert.ok(!isError, text);
    assert.equal(data.state, "not compiled");
    assert.match(text, /^Not compiled, .*Rust is not installed/);
    assert.match(data.files[1].text, /pub fn balance_of\(\n        env: Env,\n        holder: BytesN<20>,/);
  });
}
