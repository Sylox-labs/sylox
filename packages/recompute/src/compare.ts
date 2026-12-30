import type { SignalSet } from "@sylox/sdk";
import type { Signals } from "./signals.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * The names of the fields where the contract's numbers for an hour differ
 * from ours. An empty list means it holds exactly these numbers, worked out
 * from exactly this file. The fields the contract fills in by itself are
 * not compared.
 */
export function differences(held: SignalSet, signals: Signals, inputsHash: Uint8Array): string[] {
  const { issuer_actions: heldActions, ...heldNumbers } = held;
  const { issuer_actions: actions, ...numbers } = signals;
  const names = [
    ...Object.entries(numbers).filter(([name, value]) => heldNumbers[name as keyof typeof numbers] !== value),
    ...Object.entries(actions).filter(([name, value]) => heldActions[name as keyof typeof actions] !== value),
  ].map(([name]) => name);
  return hex(held.inputs_hash) === hex(inputsHash) ? names : [...names, "inputs_hash"];
}
