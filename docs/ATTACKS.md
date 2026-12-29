# Attempts to cheat

Sent to Stellar's test network by `npm run attacks` on 2026-12-29. Each one is in the ledger; the refused
ones as failed transactions.

## Lies about Ethereum

The question is how much USDC an address on Ethereum has.

| Attempt | Result | On Stellar |
| --- | --- | --- |
| Change the stored value | Refused: `StorageNotProven`. The proof of a stored value is incomplete or was changed. | [transaction](https://stellar.expert/explorer/testnet/tx/24706b46ed1c36bd466ee10ecd33d4e52172c0ad782e0a26977b786ae82efb51) |
| Change it and redo every hash above | Refused: `BadExecutionProof`. The execution block is not the one in the final beacon block. | [transaction](https://stellar.expert/explorer/testnet/tx/162d6a30f0b0f870f3edf695e01d50bff9cada5c395a8f1b2acc267dea7b9051) |
| Change the contract's code | Refused: `CodeNotProven`. The code of a contract is missing or was changed. | [transaction](https://stellar.expert/explorer/testnet/tx/1923b85e0b2a6bb35f35393d6ef49b0d9b52ea38aed739cec9a6b4940fd92ffc) |
| Change the block | Refused: `BadExecutionProof`. The execution block is not the one in the final beacon block. | [transaction](https://stellar.expert/explorer/testnet/tx/3821089ccaadf500ae7686ab0706b77c2468bd2dc9a6f0de5806f310d4024b7d) |
| Call another block final | Refused: `BadFinalityProof`. The signed block does not call this block final. | [transaction](https://stellar.expert/explorer/testnet/tx/7dcbbda36b897ce62ee27615cc194f59f8dec0727284a196ff72fbc6b64cda44) |
| Change what was signed | Refused: `BadSignature`. The validators did not sign this. | [transaction](https://stellar.expert/explorer/testnet/tx/3c8af988bc8a2141189b018e624d177d885cf51eea03723299582c2fff9e7680) |
| Claim too few signers | Refused: `NotEnoughSigners`. Fewer than two thirds of the 512 validators signed. | [transaction](https://stellar.expert/explorer/testnet/tx/3318741be288b801ac3e251c0fd6b520500865fe807a80cb3c2a8ead01f258ac) |
| Ask for a state of the last minute | Refused: `StateTooOld`. Ethereum's state is older than the caller accepts. | [transaction](https://stellar.expert/explorer/testnet/tx/9ae1f1f9d5880c95b371624a07e2fc6fb874a10fcf6efb0c2e079286c6f60ea8) |
| The truth, for comparison | Accepted: 3699202156.528297 USDC | [transaction](https://stellar.expert/explorer/testnet/tx/02097cfb73275e3b62a68821f556395c2fae3c111b92d2edfbe129d66bf122a6) |

## Lies to a Safe's account

The Safe has three owners and wants two signatures. The refusals come from the Safe's own code,
running on Stellar, except where it says otherwise.

| Attempt | Result | On Stellar |
| --- | --- | --- |
| Both owners, but Ethereum's state is older than 30 minutes | Refused: `StateTooOld`. Ethereum's state is older than the caller accepts. | [transaction](https://stellar.expert/explorer/testnet/tx/944e873aace024d84fa4fd05d6d3adc8edf3a36b4667a5726ad1e770ac8d8122) |
| One signature of two | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/382e1869b16bd17759d09556643ca043354ded4ada1d4b0763e6d778be305a24) |
| The same owner twice | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/15793acbf9e0680e292ee143ccf3e00b12f58a743e3ad0f77a3daf76d4afb5ae) |
| An owner and a stranger | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/a9d310f41c492590652c82ecd746e6f196e4797b66152f1a97ac447a9eb402d2) |
| The signatures for 25 XLM on a payment of 2,500 | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/fd5ffc77909d6f2207a3ad34ec7cfc762d08a48a209a5f6830c90ee987c3b33b) |
| Both owners, for comparison | Accepted: Send 25 XLM to GDQ6B3BDZ37OQAY2PR5M3JOVQXFNIL6T3NGKAISCPT3LV7QFD45NYB3J | [transaction](https://stellar.expert/explorer/testnet/tx/8f2754d5e8be15b17971a2abdb52001aaf364676c8bd935d900039aff5ea6c8a) |
| The same approval again | Refused: `AlreadyUsed`. This approval was used before, and Stellar remembers. | [transaction](https://stellar.expert/explorer/testnet/tx/0fcd901c71e51adf427d32d5a06d83bf5c53360110df110af25ebe571de38d0b) |
| Signatures for one Safe, used on another with the same owners | Refused: `NotApproved`. The Safe's own code does not accept the signatures for this action. | [transaction](https://stellar.expert/explorer/testnet/tx/0ff44f69633391c5bd2a39659beaeb6fd3b66abb904d05c9c5ec3073db4b2b4d) |
