# Attempts to cheat

Sent to Stellar's test network by `npm run attacks` on 2026-12-29. Each one is in the ledger; the refused
ones as failed transactions.

## Lies about Ethereum

The question is how much USDC an address on Ethereum has.

| Attempt | Result | On Stellar |
| --- | --- | --- |
| Change the stored value | Refused: `StorageNotProven`. The proof of a stored value is incomplete or was changed. | [transaction](https://stellar.expert/explorer/testnet/tx/06d2a32cd3c9b0a07785428a3c106f51c544e45a5b27f62dc9edfce968a7736e) |
| Change it and redo every hash above | Refused: `BadExecutionProof`. The execution block is not the one in the final beacon block. | [transaction](https://stellar.expert/explorer/testnet/tx/57a59e6c4992ce72d90ebe68640dba6e5fdc0220951ad38dd8dc45f9f0c8f261) |
| Change the contract's code | Refused: `CodeNotProven`. The code of a contract is missing or was changed. | [transaction](https://stellar.expert/explorer/testnet/tx/e13fa1edbe9163a6183eb31f1bb8353031b4d14d43213e73065a8501c86d6c50) |
| Change the block | Refused: `BadExecutionProof`. The execution block is not the one in the final beacon block. | [transaction](https://stellar.expert/explorer/testnet/tx/a79c6a2789f07dfa34a5ead9e2a6526d2672434ef9fe3e744a2fd95e4fbf7d94) |
| Call another block final | Refused: `BadFinalityProof`. The signed block does not call this block final. | [transaction](https://stellar.expert/explorer/testnet/tx/7a5b7a67bec1a4b2e3753150d10b36b10bfac783e20deb554ccf1903c93033b5) |
| Change what was signed | Refused: `BadSignature`. The validators did not sign this. | [transaction](https://stellar.expert/explorer/testnet/tx/d0a421dec16ad3e67a2ec133c001d6d3645650834c6a74776c96dc22c99b3967) |
| Claim too few signers | Refused: `NotEnoughSigners`. Fewer than two thirds of the 512 validators signed. | [transaction](https://stellar.expert/explorer/testnet/tx/2c2e4fa239cd18e86a5079e8bc816367ac1baafa6903fe91437cfbe5c0b5a87d) |
| Ask for a state of the last minute | Refused: `StateTooOld`. Ethereum's state is older than the caller accepts. | [transaction](https://stellar.expert/explorer/testnet/tx/cde32d50e85c4f05f42c68a68cb540cbe12e7e9e09a8e6a77dd38aa73c70a31e) |
| The truth, for comparison | Accepted: 3749899179.386861 USDC | [transaction](https://stellar.expert/explorer/testnet/tx/ab695200b241f6a4beba38d7b2b9e08c8486f730c5b0e041d71b5dbc96df6e77) |

## Lies to a Safe's account

The Safe has three owners and wants two signatures. The refusals come from the Safe's own code,
running on Stellar, except where it says otherwise.

| Attempt | Result | On Stellar |
| --- | --- | --- |
| Both owners, but Ethereum's state is older than 30 minutes | Refused: `StateTooOld`. Ethereum's state is older than the caller accepts. | [transaction](https://stellar.expert/explorer/testnet/tx/ee8042019185d250e8876d05f192e917c51ff8f8a93000bc3ee233cd0343af50) |
| One signature of two | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/ff149233c745bc5303150e67cdea1dac89b4145e6f9ae58e833a0a4659781ea2) |
| The same owner twice | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/6b7e7d701e1aa0b32605a29a7f4bf4494a2cebf5e1ad80e1ca7cf711f9aee665) |
| An owner and a stranger | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/ba5ed947df95fb6c433c883ea8a8adf1092c62f3c88c61cc5fd55562e10b1813) |
| The signatures for 25 XLM on a payment of 2,500 | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/7e0d52c36523c0fce621e3edbfd9f4bc28dceb2a969a37eb00dc7138813d133b) |
| Both owners, for comparison | Accepted: Send 25 XLM to GCJWSZKXIZCZKUGTGTAMXO3TUTPI4GZJ6D7UONYRPWYBQPM7J7VDDVUO | [transaction](https://stellar.expert/explorer/testnet/tx/9ba39977984eff07723e3dfa6dd658882df1c53047125778ef36fe22a9696a39) |
| The same approval again | Refused: `AlreadyUsed`. This approval was used before, and Stellar remembers. | [transaction](https://stellar.expert/explorer/testnet/tx/2a0d2263b0e97de07138e006cbc6dba582d1629c54e965c0a41494e808d683d5) |
| Signatures for one Safe, used on another with the same owners | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/67e0bacec6fdf1031a924e0ab2f27337898098188226e7752b33bd03d2a0bded) |
