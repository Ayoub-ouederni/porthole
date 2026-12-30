/** Entries of Stellar's ledger. */
import { xdr } from "@stellar/stellar-sdk";

export const entryXdr = (data: xdr.LedgerEntryData): string =>
  new xdr.LedgerEntry({ lastModifiedLedgerSeq: 0, data, ext: xdr.LedgerEntryExt.v0() }).toXdr("base64");

/** The key under which Stellar keeps an entry of the kinds that contracts use. */
export function ledgerKey(data: xdr.LedgerEntryData): xdr.LedgerKey {
  switch (data.type) {
    case "contractData": {
      const { contract, key, durability } = data.contractData;
      return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
    }
    case "contractCode":
      return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: data.contractCode.hash }));
    case "account":
      return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: data.account.accountId }));
    case "trustline": {
      const { accountId, asset } = data.trustLine;
      return xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset }));
    }
    default:
      throw new Error(`contracts do not use entries of type ${data.type}`);
  }
}
