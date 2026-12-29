// stellar-sdk 14 and 15 have a browser build for their main entry only.
// Loading a class from "@stellar/stellar-sdk/contract" in a browser
// there throws "Buffer is not defined", so every score read would fail.
// This makes a generated client.ts take its two classes from the main
// entry, and only types from "/contract".
const CONTRACT_IMPORT = /^import \{(.+)\} from '@stellar\/stellar-sdk\/contract';$/m;
const MAIN_IMPORT = "import {Address, xdr} from '@stellar/stellar-sdk';";
const CLASSES = ["Spec", "Client as ContractClient"];

/** Throws if `stellar-js generate` ever changes the imports it writes. */
export function browserSafeClient(source) {
  const names = CONTRACT_IMPORT.exec(source)?.[1].split(", ") ?? [];
  if (!CLASSES.every((name) => names.includes(name)) || !source.includes(MAIN_IMPORT)) {
    throw new Error("client.ts does not start with the imports stellar-js generate is known to write.");
  }
  const types = names.filter((name) => !CLASSES.includes(name)).join(", ");
  return source
    .replace(CONTRACT_IMPORT, `import type {${types}} from '@stellar/stellar-sdk/contract';`)
    .replace(
      MAIN_IMPORT,
      "import {Address, contract, xdr} from '@stellar/stellar-sdk';\n\nconst {Client: ContractClient, Spec} = contract;",
    );
}
