# Security notes

Porthole runs on Stellar's test network. Do not give it real money.

- **Whoever deploys a light client chooses the block it starts from.** `npm run verify` compares it,
  and the contracts, with this repository and with Ethereum. After the deployment nobody can change
  its settings or its code.
- **Ethereum's sync committee is trusted.** Its members are not punished for signing a false block, as
  validators otherwise are.
- **Time.** Ethereum needs 13 to 20 minutes to make a block final. The account accepts a state up to
  30 minutes old, so an owner who was just removed can still sign for that long.
- **If Ethereum stops making blocks final, the Safe's account waits.** After more than a day the light
  client can follow a change of validators only while two thirds of the committee still sign, and after
  14 days without a final block it stops for good. This is tested on a simulated chain.
- **Choose the way out in advance.** While all is well, the Safe can move its account to another
  Porthole, or name an address that may do so once the account has approved nothing for a time that the
  Safe chooses, 30 days or more. That address then controls the account. Without it, a frozen account
  stays frozen.
- **The light client needs news at least every 14 days.** A
  [daily job](.github/workflows/keep.yml) brings them, and anybody else can.
- **The types of an answer come from whoever asks.** Bytes that a type does not allow are refused, but a
  number read as another kind of number is not noticed.
- **Wallets show a hash.** A wallet that signs for a Safe displays a `SafeMessage` hash, not the sentence
  that the page shows. Compare the hash before you sign.
- **The demo's Safe is public.** Anybody can change it with the published test keys.
