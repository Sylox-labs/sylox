import { setTimeout as sleep } from "node:timers/promises";
import { Keypair, TransactionBuilder, rpc, type Transaction } from "@stellar/stellar-sdk";
import { basicNodeSigner } from "@stellar/stellar-sdk/contract";
import type { Signals } from "@sylox/recompute";
import { extractErrorCode, riskOracleClient, type Signer, type SignalSet, type SyloxNetwork } from "@sylox/sdk";

/** The contract looked at an hour and said no. The code says why. */
export class Refused extends Error {
  constructor(readonly code: number) {
    super(`the contract refused it with error ${code}`);
    this.name = "Refused";
  }
}

/** An hour the contract has agreed to take, in a trial run that changed nothing. */
export interface Prepared {
  /** The most it can cost, in the smallest unit of XLM. */
  maxFee: bigint;
  /** Signs it, sends it, waits for the ledger, and returns what it cost. An error does not mean that it was not posted. */
  send(): Promise<bigint>;
}

/** The numbers that the contract keeps at hand for every hour of the last ten days. It works out the score from these. */
export type HeldNumbers = Pick<Signals, "peg_ratio" | "liquidity_2pct" | "redemption_net" | "supply"> &
  Pick<Signals["issuer_actions"], "clawback_amount" | "auth_revocations">;

/** The same numbers, of an hour that we worked out. */
export function atHand({ peg_ratio, liquidity_2pct, redemption_net, supply, issuer_actions }: Signals): HeldNumbers {
  const { clawback_amount, auth_revocations } = issuer_actions;
  return { peg_ratio, liquidity_2pct, redemption_net, supply, clawback_amount, auth_revocations };
}

/** The parts of the risk oracle the keeper uses, for one token. */
export interface Oracle {
  /** The hours the contract remembers, up to ten days back, whoever posted them. */
  postedHours(): Promise<Map<number, HeldNumbers>>;
  /** What the contract holds for an hour that was just sent, or null when it never arrived. */
  landed(hour: number): Promise<SignalSet | null>;
  /** Whether this hour was posted before and lost a dispute. */
  wasOverturned(hour: number): Promise<boolean>;
  prepare(hour: number, signals: Signals, inputsHash: Uint8Array): Promise<Prepared>;
}

export function signerFrom(secret: string, networkPassphrase: string): Signer {
  const pair = Keypair.fromSecret(secret);
  return { publicKey: pair.publicKey(), signTransaction: basicNodeSigner(pair, networkPassphrase).signTransaction };
}

/** A transaction that has not reached the ledger after this long never will. */
const TRANSACTION_SECS = 60;
const READ_TIMEOUT_MS = 30_000;
/** Longer than a transaction can live, so that giving up here means that it is over. */
const SEND_TIMEOUT_MS = (TRANSACTION_SECS + 30) * 1_000;
/** The pauses before each look for an hour that was just sent. One address can stand for several servers, and one of them can be a ledger late. */
const LOOK_AFTER_MS = [0, 5_000, 10_000];
/** What we offer for a place in the ledger, in the smallest unit of XLM. The least allowed is 100, and more only helps when it is busy. */
const PLACE_IN_LEDGER_FEE = "10000";

/** The SDK would wait for a silent server without end. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const done = new AbortController();
  const tooLate = sleep(ms, undefined, { signal: done.signal }).then(() => {
    throw new Error("the server did not answer in time");
  });
  try {
    return await Promise.race([work, tooLate]);
  } finally {
    done.abort();
  }
}

/** Reads need no signer. Posting needs the keeper's. */
export function riskOracle(network: SyloxNetwork, token: string, keeper: string, signer?: Signer): Oracle {
  // Trial runs need the keeper's address, and only sending needs its key.
  const signing: Signer = signer ?? { publicKey: keeper, signTransaction: () => Promise.reject(new Error("no key was given")) };
  const client = riskOracleClient(network, signing);
  return {
    async postedHours() {
      const { result: slots } = await within(READ_TIMEOUT_MS, client.ring({ asset: token }));
      return new Map(slots.filter((slot) => slot.state.tag !== "Empty").map((slot) => [Number(slot.epoch), slot]));
    },

    async landed(hour) {
      for (const ms of LOOK_AFTER_MS) {
        await sleep(ms);
        const { result } = await within(READ_TIMEOUT_MS, client.signals({ asset: token, epoch: BigInt(hour) }));
        if (result) return result;
      }
      return null;
    },

    async wasOverturned(hour) {
      const { result } = await within(READ_TIMEOUT_MS, client.overturned_signals({ asset: token, epoch: BigInt(hour) }));
      return Boolean(result);
    },

    async prepare(hour, signals, inputsHash) {
      const s: SignalSet = {
        ...signals,
        epoch: BigInt(hour),
        inputs_hash: inputsHash,
        // The contract fills these three in by itself.
        endpoint: { tag: "Unknown", values: undefined },
        posted_at: 0n,
        poster: keeper,
      };
      const tx = await within(
        READ_TIMEOUT_MS,
        client.post_signals({ keeper, asset: token, s }, { fee: PLACE_IN_LEDGER_FEE, timeoutInSeconds: TRANSACTION_SECS }),
      );
      const code = extractErrorCode(tx);
      if (code !== null) throw new Refused(code);
      // Throws when the trial run failed in any other way.
      void tx.simulationData;
      return {
        maxFee: BigInt(tx.built!.fee),
        async send() {
          // Signed here and not by the SDK, which adds the cost of the call to the fee a second time.
          const { signedTxXdr } = await signing.signTransaction(tx.built!.toXdr(), { networkPassphrase: network.networkPassphrase });
          tx.signed = TransactionBuilder.fromXdr(signedTxXdr, network.networkPassphrase) as Transaction;
          const sent = await within(SEND_TIMEOUT_MS, tx.send());
          const outcome = sent.getTransactionResponse;
          if (outcome?.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error("the transaction failed on the ledger");
          return outcome.resultXdr.feeCharged;
        },
      };
    },
  };
}
