import type { SignalSet } from "@sylox/sdk";
import { describe, expect, it } from "vitest";
import { differences } from "./compare.js";
import type { Signals } from "./signals.js";

const OURS: Signals = {
  peg_ratio: 1n,
  peg_ratio_p10: 2n,
  liquidity_2pct: 3n,
  redemption_net: -4n,
  supply: 5n,
  supply_change_bps: 6,
  issuer_actions: { auth_revocations: 7, clawback_amount: 8n, clawbacks: 9, flag_changes: 10 },
};
const HASH = Uint8Array.from({ length: 32 }, (_, i) => i);

/** The same hour as the contract holds it, with what it filled in by itself. */
const HELD: SignalSet = {
  ...OURS,
  epoch: 499_604n,
  inputs_hash: HASH,
  endpoint: { tag: "Up", values: undefined },
  posted_at: 1_798_578_330n,
  poster: "GCWWB2WYVRE4SSMASR6EMFQ7D3K6BEOLN5UQAXGS5YWPX2ZJ44JYKER5",
};

describe("differences", () => {
  it("is empty when the contract holds exactly our numbers", () => {
    expect(differences(HELD, OURS, HASH)).toStrictEqual([]);
  });

  it.each<[string, Partial<SignalSet>]>([
    ["peg_ratio", { peg_ratio: 2n }],
    ["peg_ratio_p10", { peg_ratio_p10: 1n }],
    ["liquidity_2pct", { liquidity_2pct: 4n }],
    ["redemption_net", { redemption_net: 4n }],
    ["supply", { supply: 6n }],
    ["supply_change_bps", { supply_change_bps: 5 }],
  ])("names %s when only that differs", (name, change) => {
    expect(differences({ ...HELD, ...change }, OURS, HASH)).toStrictEqual([name]);
  });

  it.each<[string, Partial<SignalSet["issuer_actions"]>]>([
    ["auth_revocations", { auth_revocations: 8 }],
    ["clawback_amount", { clawback_amount: 9n }],
    ["clawbacks", { clawbacks: 10 }],
    ["flag_changes", { flag_changes: 11 }],
  ])("names %s when only that differs", (name, change) => {
    expect(differences({ ...HELD, issuer_actions: { ...HELD.issuer_actions, ...change } }, OURS, HASH)).toStrictEqual([name]);
  });

  it.each([
    ["another first byte", Uint8Array.from(HASH, (byte, i) => (i === 0 ? 1 : byte))],
    ["another last byte", Uint8Array.from(HASH, (byte, i) => (i === 31 ? 30 : byte))],
    ["the bytes in another order", Uint8Array.from(HASH).reverse()],
    ["a byte less", HASH.slice(0, 31)],
    ["a byte more", Uint8Array.from([...HASH, 0])],
    ["no bytes", new Uint8Array()],
  ])("names the fingerprint when the contract has %s", (_what, held) => {
    expect(differences({ ...HELD, inputs_hash: held }, OURS, HASH)).toStrictEqual(["inputs_hash"]);
  });

  it("takes the same bytes as the same fingerprint, whatever holds them", () => {
    const larger = Uint8Array.from([99, ...HASH, 99]);
    for (const held of [Buffer.from(HASH), Uint8Array.from(HASH), larger.subarray(1, 33)]) {
      expect(differences({ ...HELD, inputs_hash: held }, OURS, HASH)).toStrictEqual([]);
      expect(differences(HELD, OURS, held)).toStrictEqual([]);
    }
  });

  it("names everything that differs, in one fixed order", () => {
    const other: SignalSet = {
      ...HELD,
      peg_ratio: 0n,
      peg_ratio_p10: 0n,
      liquidity_2pct: 0n,
      redemption_net: 0n,
      supply: 0n,
      supply_change_bps: 0,
      issuer_actions: { auth_revocations: 0, clawback_amount: 0n, clawbacks: 0, flag_changes: 0 },
      inputs_hash: new Uint8Array(32),
    };
    expect(differences(other, OURS, HASH)).toStrictEqual([
      "peg_ratio", "peg_ratio_p10", "liquidity_2pct", "redemption_net", "supply", "supply_change_bps",
      "auth_revocations", "clawback_amount", "clawbacks", "flag_changes", "inputs_hash",
    ]);
  });

  it("does not compare what the contract fills in by itself", () => {
    const other: SignalSet = { ...HELD, endpoint: { tag: "Down", values: undefined }, posted_at: 0n, poster: "someone else" };
    expect(differences(other, OURS, HASH)).toStrictEqual([]);
  });

  it("sees a number too large to be exact in a plain JavaScript number", () => {
    const large = 2n ** 53n;
    expect(differences({ ...HELD, supply: large + 1n }, { ...OURS, supply: large }, HASH)).toStrictEqual(["supply"]);
  });
});
