import { Account, Address, Contract, Keypair, Networks as Passphrases, SorobanDataBuilder, TransactionBuilder, Operation, rpc, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { differences, type Signals } from "@sylox/recompute";
import { Networks, extractErrorCode, riskOracleClient, type SignalSet, type Signer } from "@sylox/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Refused, riskOracle, signerFrom, type Oracle } from "./oracle.js";
import { messageOf } from "./post.js";

vi.mock("@sylox/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sylox/sdk")>()),
  riskOracleClient: vi.fn(),
  extractErrorCode: vi.fn(),
}));

// The fake clock does not reach this module, so its one function is built again on a timer that the clock does reach.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, value: unknown, { signal }: { signal?: AbortSignal } = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(value), ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      });
    }),
}));

const real = await vi.importActual<typeof import("@sylox/sdk")>("@sylox/sdk");

const NETWORK = Networks.Testnet;
const TOKEN = NETWORK.demoAsset.contract_id;
const PAIR = Keypair.random();
const KEEPER = PAIR.publicKey();
const HOUR = 499_700;

/** Every number is different, so that no two of them can be mixed up unseen. */
const SIGNALS: Signals = {
  peg_ratio: 10_000_001n,
  peg_ratio_p10: 9_999_002n,
  liquidity_2pct: 507_627_227_603n,
  redemption_net: -20_000_000_004n,
  supply: 10_000_000_000_005n,
  supply_change_bps: -46,
  issuer_actions: { auth_revocations: 7, clawback_amount: 5_000_000_008n, clawbacks: 9, flag_changes: 10 },
};
const HASH = new Uint8Array(32).map((_, i) => i * 7);

beforeEach(() => {
  vi.mocked(extractErrorCode).mockReturnValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

/** An oracle on a client that has only these functions. Reaching for any other, such as `build_hour`, is an error. */
function oracleWith(functions: Record<string, unknown>, signer?: Signer): Oracle {
  const client = new Proxy(functions, {
    get(target, name) {
      if (typeof name === "string" && name in target) return target[name];
      throw new Error(`the keeper has no business with ${String(name)}`);
    },
  });
  vi.mocked(riskOracleClient).mockReturnValue(client as never);
  return riskOracle(NETWORK, TOKEN, KEEPER, signer);
}

/** For the tests that do not look at what a transaction does. */
const anyTransaction = (account: string, fee: string) =>
  new TransactionBuilder(new Account(account, "7"), { fee, networkPassphrase: Passphrases.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: "9" }))
    .setTimeout(60)
    .build();

/** A trial run that went well, the way the SDK gives it back. */
function goodTrial(send: () => Promise<unknown> = async () => ({})) {
  return { simulationData: {}, built: anyTransaction(KEEPER, "1010000"), signed: undefined as Transaction | undefined, send: vi.fn(send) };
}

/** Gets an hour ready with the keeper's key at hand. */
const prepareWith = (send: () => Promise<unknown>) =>
  oracleWith({ post_signals: async () => goodTrial(send) }, signerFrom(PAIR.secret(), Passphrases.TESTNET)).prepare(HOUR, SIGNALS, HASH);

const onLedger = (status: string, feeCharged: bigint) => async () => ({ getTransactionResponse: { status, resultXdr: { feeCharged } } });

describe("reading", () => {
  const slot = (epoch: bigint, tag: string, supply: bigint) => ({ epoch, state: { tag, values: undefined }, supply });

  it("lists the hours the contract holds, without the empty places", async () => {
    const ring = vi.fn(async () => ({
      result: [
        slot(0n, "Empty", 0n),
        slot(499_698n, "Final", 11n),
        slot(499_699n, "Disputed", 12n),
        // An overturned hour leaves an empty place.
        slot(499_697n, "Empty", 99n),
        slot(499_700n, "Pending", 13n),
      ],
    }));
    const posted = await oracleWith({ ring }).postedHours();
    expect([...posted].map(([hour, { supply }]) => [hour, supply])).toEqual([[499_698, 11n], [499_699, 12n], [499_700, 13n]]);
    expect(ring.mock.calls).toEqual([[{ asset: TOKEN }]]);
  });

  it("lists nothing for a contract that never got an hour", async () => {
    const ring = async () => ({ result: Array.from({ length: 240 }, () => slot(0n, "Empty", 0n)) });
    expect(await oracleWith({ ring }).postedHours()).toEqual(new Map());
  });

  it("gives what the contract holds for an hour that was just sent", async () => {
    const held = { ...SIGNALS, epoch: BigInt(HOUR) };
    const signals = vi.fn(async () => ({ result: held }));
    expect(await oracleWith({ signals }).landed(HOUR)).toBe(held);
    expect(signals.mock.calls).toEqual([[{ asset: TOKEN, epoch: 499_700n }]]);
  });

  it("looks again after 5 more seconds, and after another 10, because one address can stand for several servers", async () => {
    vi.useFakeTimers();
    const held = { ...SIGNALS, epoch: BigInt(HOUR) };
    const answers = [null, undefined, held];
    const signals = vi.fn(async () => ({ result: answers.shift() }));
    const looking = oracleWith({ signals }).landed(HOUR);
    for (const [ms, looks] of [[0, 1], [4_999, 1], [1, 2], [9_999, 2], [1, 3]] as const) {
      await vi.advanceTimersByTimeAsync(ms);
      expect(signals).toHaveBeenCalledTimes(looks);
    }
    expect(await looking).toBe(held);
    expect(signals.mock.calls).toEqual([1, 2, 3].map(() => [{ asset: TOKEN, epoch: 499_700n }]));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives null for an hour that never arrived, after three looks", async () => {
    vi.useFakeTimers();
    const signals = vi.fn(async () => ({ result: null }));
    const looking = oracleWith({ signals }).landed(HOUR);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await looking).toBeNull();
    expect(signals).toHaveBeenCalledTimes(3);
  });

  it.each([
    [null, false],
    [undefined, false],
    [{ epoch: 499_700n }, true],
  ])("knows whether an hour was overturned: %o", async (result, overturned) => {
    const overturned_signals = vi.fn(async () => ({ result }));
    expect(await oracleWith({ overturned_signals }).wasOverturned(HOUR)).toBe(overturned);
    expect(overturned_signals.mock.calls).toEqual([[{ asset: TOKEN, epoch: 499_700n }]]);
  });

  it.each<[string, (oracle: Oracle) => Promise<unknown>]>([
    ["ring", (oracle) => oracle.postedHours()],
    ["signals", (oracle) => oracle.landed(HOUR)],
    ["overturned_signals", (oracle) => oracle.wasOverturned(HOUR)],
    ["post_signals", (oracle) => oracle.prepare(HOUR, SIGNALS, HASH)],
  ])("passes on what goes wrong in %s", async (name, ask) => {
    // The SDK throws a server's answer as it came.
    const answer = { code: -32603, message: "internal error" };
    await expect(ask(oracleWith({ [name]: () => Promise.reject(answer) }))).rejects.toBe(answer);
  });
});

describe("the client", () => {
  it("gets the network as it is, and the keeper's address with no key", async () => {
    oracleWith({});
    expect(riskOracleClient).toHaveBeenCalledTimes(1);
    const [network, signer] = vi.mocked(riskOracleClient).mock.calls[0]!;
    expect(network).toBe(NETWORK);
    expect(signer?.publicKey).toBe(KEEPER);
    await expect(signer?.signTransaction("anything")).rejects.toThrow("no key was given");
  });

  it("gets the keeper's signer when there is one", () => {
    const signer = { publicKey: KEEPER, signTransaction: vi.fn() };
    riskOracle(NETWORK, TOKEN, KEEPER, signer);
    expect(vi.mocked(riskOracleClient).mock.calls).toEqual([[NETWORK, signer]]);
    expect(vi.mocked(riskOracleClient).mock.calls[0]![1]).toBe(signer);
  });
});

describe("preparing an hour", () => {
  it("sends the contract exactly these numbers, this fee and this time limit", async () => {
    const post_signals = vi.fn(async () => goodTrial());
    await oracleWith({ post_signals }).prepare(HOUR, SIGNALS, HASH);
    expect(post_signals.mock.calls).toStrictEqual([
      [
        {
          keeper: KEEPER,
          asset: TOKEN,
          s: {
            epoch: 499_700n,
            peg_ratio: 10_000_001n,
            peg_ratio_p10: 9_999_002n,
            liquidity_2pct: 507_627_227_603n,
            redemption_net: -20_000_000_004n,
            supply: 10_000_000_000_005n,
            supply_change_bps: -46,
            issuer_actions: { auth_revocations: 7, clawback_amount: 5_000_000_008n, clawbacks: 9, flag_changes: 10 },
            inputs_hash: HASH,
            endpoint: { tag: "Unknown", values: undefined },
            posted_at: 0n,
            poster: KEEPER,
          },
        },
        { fee: "10000", timeoutInSeconds: 60 },
      ],
    ]);
  });

  it("only asks, and signs nothing until it is told to send", async () => {
    const trial = goodTrial(onLedger("SUCCESS", 5n));
    const signTransaction = vi.fn(signerFrom(PAIR.secret(), Passphrases.TESTNET).signTransaction);
    const prepared = await oracleWith({ post_signals: async () => trial }, { publicKey: KEEPER, signTransaction }).prepare(HOUR, SIGNALS, HASH);
    expect(signTransaction).not.toHaveBeenCalled();
    expect(trial.send).not.toHaveBeenCalled();
    await prepared.send();
    // Exactly the transaction that was tried, so that nothing about it can change after the limits were checked.
    expect(signTransaction.mock.calls).toEqual([[trial.built.toXdr(), { networkPassphrase: Passphrases.TESTNET }]]);
    expect(trial.signed!.hash()).toEqual(trial.built.hash());
    expect(trial.signed!.signatures).toHaveLength(1);
    expect(trial.send).toHaveBeenCalledTimes(1);
  });

  it("gives the fee of the built transaction as the most it can cost", async () => {
    const prepared = await oracleWith({ post_signals: async () => goodTrial() }).prepare(HOUR, SIGNALS, HASH);
    expect(prepared.maxFee).toBe(1_010_000n);
  });

  it.each([102, 103, 104, 115, 999])("turns the contract's error %i into a refusal", async (code) => {
    const trial = goodTrial();
    vi.mocked(extractErrorCode).mockReturnValue(code);
    const preparing = oracleWith({ post_signals: async () => trial }).prepare(HOUR, SIGNALS, HASH);
    await expect(preparing).rejects.toBeInstanceOf(Refused);
    await expect(preparing).rejects.toMatchObject({ code, message: `the contract refused it with error ${code}` });
    expect(vi.mocked(extractErrorCode).mock.calls[0]![0]).toBe(trial);
  });

  it("throws when the trial run failed in another way, and does not call that a refusal", async () => {
    const trial = {
      ...goodTrial(),
      get simulationData(): unknown {
        throw new Error("Transaction simulation failed");
      },
    };
    const preparing = oracleWith({ post_signals: async () => trial }).prepare(HOUR, SIGNALS, HASH);
    await expect(preparing).rejects.toThrow("Transaction simulation failed");
    await expect(preparing).rejects.not.toBeInstanceOf(Refused);
  });
});

describe("sending an hour", () => {
  it("gives back what the ledger took, and not what was offered", async () => {
    const prepared = await prepareWith(onLedger("SUCCESS", 812_345n));
    expect(await prepared.send()).toBe(812_345n);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["it failed on the ledger", onLedger("FAILED", 812_345n)],
    ["the ledger never showed it", onLedger("NOT_FOUND", 0n)],
    ["there was no answer about it", async () => ({})],
  ])("is an error when %s", async (_, send) => {
    const prepared = await prepareWith(send);
    await expect(prepared.send()).rejects.toThrow("the transaction failed on the ledger");
  });

  it("passes on what the SDK throws", async () => {
    const prepared = await prepareWith(() => Promise.reject(new Error("socket hang up")));
    await expect(prepared.send()).rejects.toThrow("socket hang up");
  });
});

describe("a silent server", () => {
  const never = () => new Promise<never>(() => {});
  const asks: [string, number, () => Promise<unknown>][] = [
    ["postedHours", 30_000, () => oracleWith({ ring: never }).postedHours()],
    ["landed", 30_000, () => oracleWith({ signals: never }).landed(HOUR)],
    ["wasOverturned", 30_000, () => oracleWith({ overturned_signals: never }).wasOverturned(HOUR)],
    ["prepare", 30_000, () => oracleWith({ post_signals: never }).prepare(HOUR, SIGNALS, HASH)],
    // Longer than the 60 seconds a transaction can live. Giving up earlier could count an hour as not posted that still arrives.
    ["send", 90_000, async () => (await prepareWith(never)).send()],
  ];

  it.each(asks)("is given up on: %s, after %i ms", async (_, ms, ask) => {
    vi.useFakeTimers();
    let outcome = "waiting";
    void ask().then(
      () => (outcome = "answered"),
      (error: Error) => (outcome = error.message),
    );
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(outcome).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe("the server did not answer in time");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is still in time a moment before that, and leaves no timer that keeps the program running", async () => {
    vi.useFakeTimers();
    const ring = () => new Promise((resolve) => setTimeout(() => resolve({ result: [] }), 29_999));
    const asked = oracleWith({ ring }).postedHours();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(await asked).toEqual(new Map());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("may still fail after we gave up, which must not end the program", async () => {
    vi.useFakeTimers();
    let fail = (_: Error): void => undefined;
    const asked = oracleWith({ ring: () => new Promise((_, reject) => (fail = reject)) }).postedHours();
    const gaveUp = expect(asked).rejects.toThrow("the server did not answer in time");
    await vi.advanceTimersByTimeAsync(30_000);
    await gaveUp;
    fail(new Error("too late"));
    // An error that nobody catches fails the whole test run.
    await vi.advanceTimersByTimeAsync(0);
  });
});

/** From here on the real SDK does the work, and only the server is made up. */
describe("with the real SDK", () => {
  const pair = Keypair.random();
  const keeper = pair.publicKey();
  const RESOURCE_FEE = 1_000_000n;
  const NOW = 1_798_923_900;

  let server: ReturnType<typeof fakeServer>;

  function fakeServer() {
    const data = new SorobanDataBuilder().setResourceFee(RESOURCE_FEE).setReadWrite([new Contract(NETWORK.contracts.riskOracle).getFootprint()]);
    const answer = { id: "1", latestLedger: 10, events: [], _parsed: true };
    const good = { ...answer, transactionData: data, minResourceFee: RESOURCE_FEE.toString(), result: { auth: [], retval: xdr.ScVal.scvVoid() } };
    // A result as the ledger writes it, with 812,345 as the fee it took.
    const result = Buffer.from("AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=", "base64");
    result.writeBigInt64BE(812_345n);
    const sent: Transaction[] = [];
    return {
      sent,
      good,
      answer,
      simulation: good as object,
      getAccount: async (id: string) => new Account(id, "41"),
      async simulateTransaction() {
        return this.simulation;
      },
      async sendTransaction(tx: Transaction) {
        sent.push(tx);
        return { status: "PENDING", hash: tx.hash().toString() };
      },
      getTransaction: async () => ({ status: "SUCCESS", resultXdr: xdr.TransactionResult.fromXDR(result.toString("base64"), "base64") }),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 });
    server = fakeServer();
    vi.mocked(extractErrorCode).mockImplementation(real.extractErrorCode);
    vi.mocked(riskOracleClient).mockImplementation((network, signer) => {
      const client = real.riskOracleClient(network, signer);
      client.options.server = server as never;
      return client;
    });
  });

  const withKey = () => riskOracle(NETWORK, TOKEN, keeper, signerFrom(pair.secret(), Passphrases.TESTNET));

  /** What a transaction asks for: the contract, its function and the values. */
  function callIn(tx: Transaction) {
    const [operation, ...others] = tx.operations;
    if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract" || others.length > 0) {
      throw new Error("not exactly one call of a contract");
    }
    const { contractAddress, functionName, args } = operation.func.value;
    return { contract: Address.fromScAddress(contractAddress).toString(), name: functionName.toString(), args: args.map((arg) => scValToNative(arg) as unknown) };
  }

  it("posts one hour: the right call, signed by the keeper, good for 60 seconds", async () => {
    const prepared = await withKey().prepare(HOUR, SIGNALS, HASH);
    expect(server.sent).toEqual([]);
    expect(await prepared.send()).toBe(812_345n);

    expect(server.sent).toHaveLength(1);
    const tx = server.sent[0]!;
    expect(callIn(tx)).toEqual({
      contract: NETWORK.contracts.riskOracle,
      name: "post_signals",
      args: [keeper, TOKEN, { ...SIGNALS, epoch: 499_700n, inputs_hash: HASH, endpoint: ["Unknown"], posted_at: 0n, poster: keeper }],
    });
    expect(tx.source).toBe(keeper);
    expect(tx.timeBounds?.maxTime).toBe(String(NOW + 60));
    expect(tx.signatures).toHaveLength(1);
    expect(Keypair.fromPublicKey(keeper).verify(tx.hash(), tx.signatures[0]!.signature as never)).toBe(true);
  });

  it("puts the cost of the call and the fee for a place in the ledger together", async () => {
    expect((await withKey().prepare(HOUR, SIGNALS, HASH)).maxFee).toBe(1_010_000n);
  });

  // The SDK's own way to sign and send adds the cost of the call to the fee a second time.
  it("never offers more than the amount that was checked against the limits", async () => {
    const prepared = await withKey().prepare(HOUR, SIGNALS, HASH);
    await prepared.send();
    expect(BigInt(server.sent[0]!.fee)).toBeLessThanOrEqual(prepared.maxFee);
  });

  it("makes a trial run without a key, and cannot send it", async () => {
    const prepared = await riskOracle(NETWORK, TOKEN, keeper).prepare(HOUR, SIGNALS, HASH);
    expect(prepared.maxFee).toBe(1_010_000n);
    await expect(prepared.send()).rejects.toThrow("no key was given");
    expect(server.sent).toEqual([]);
  });

  it("finds the contract's code in a real error text", async () => {
    server.simulation = { ...server.answer, error: "HostError: Error(Contract, #103)\n\nEvent log (newest first):\n   0: [Failed Diagnostic Event]" };
    await expect(withKey().prepare(HOUR, SIGNALS, HASH)).rejects.toMatchObject({ name: "Refused", code: 103 });
    expect(server.sent).toEqual([]);
  });

  it.each([
    ["the contract crashed", () => ({ ...server.answer, error: "HostError: Error(WasmVm, InvalidAction)" }), "HostError: Error(WasmVm, InvalidAction)"],
    ["the contract's data has to be brought back first", () => ({ ...server.good, restorePreamble: { minResourceFee: "5", transactionData: server.good.transactionData } }), "You need to restore some contract state"],
  ])("throws when %s, and sends nothing", async (_, simulation, message) => {
    server.simulation = simulation();
    const preparing = withKey().prepare(HOUR, SIGNALS, HASH);
    await expect(preparing).rejects.toThrow(message);
    await expect(preparing).rejects.not.toBeInstanceOf(Refused);
    expect(server.sent).toEqual([]);
  });

  it("does not say that the keeper's account is gone when the server was only out of reach", async () => {
    const network = new rpc.Server(NETWORK.rpcUrl);
    vi.spyOn(network, "getLedgerEntry").mockRejectedValue(new Error("fetch failed"));
    server.getAccount = (id) => network.getAccount(id);
    const failure = await withKey().prepare(HOUR, SIGNALS, HASH).catch((error: unknown) => error);
    expect(messageOf(failure)).toBe("the keeper's account could not be read");
    expect(server.sent).toEqual([]);
  });

  it("reads an hour that was posted in the form that it is compared in", async () => {
    const held: SignalSet = { ...SIGNALS, epoch: 499_700n, inputs_hash: HASH, endpoint: { tag: "Up", values: undefined }, posted_at: 5n, poster: keeper };
    const spec = (real.riskOracleClient(NETWORK) as unknown as { spec: { funcArgsToScVals(name: string, args: object): xdr.ScVal[] } }).spec;
    // The same encoding as in a post is what the contract answers with.
    const retval = spec.funcArgsToScVals("post_signals", { keeper, asset: TOKEN, s: held })[2];
    server.simulation = { ...server.good, result: { auth: [], retval } };
    const looking = riskOracle(NETWORK, TOKEN, keeper).landed(HOUR);
    await vi.advanceTimersByTimeAsync(0);
    const found = await looking;
    expect(found).toMatchObject({ epoch: 499_700n, endpoint: { tag: "Up" }, posted_at: 5n, poster: keeper });
    expect(differences(found!, SIGNALS, HASH)).toEqual([]);
    expect(differences(found!, { ...SIGNALS, supply: 1n }, HASH)).toEqual(["supply"]);
  });
});

describe("signerFrom", () => {
  const pair = Keypair.random();
  const unsigned = () => anyTransaction(pair.publicKey(), "100");

  it("signs for the account the key belongs to", async () => {
    const signer = signerFrom(pair.secret(), Passphrases.TESTNET);
    expect(signer.publicKey).toBe(pair.publicKey());

    const tx = unsigned();
    const { signedTxXdr, signerAddress } = await signer.signTransaction(tx.toXDR());
    const signed = TransactionBuilder.fromXDR(signedTxXdr, Passphrases.TESTNET) as Transaction;
    expect(signerAddress).toBe(pair.publicKey());
    expect(signed.hash()).toEqual(tx.hash());
    expect(signed.signatures).toHaveLength(1);
    const signature = signed.signatures[0]!.signature as never;
    expect(Keypair.fromPublicKey(pair.publicKey()).verify(tx.hash(), signature)).toBe(true);
    expect(Keypair.random().verify(tx.hash(), signature)).toBe(false);
  });

  it("signs for the network it was made for, and for no other", async () => {
    const tx = unsigned();
    const { signedTxXdr } = await signerFrom(pair.secret(), Passphrases.PUBLIC).signTransaction(tx.toXDR());
    const signature = (TransactionBuilder.fromXDR(signedTxXdr, Passphrases.PUBLIC) as Transaction).signatures[0]!.signature as never;
    expect(pair.verify(tx.hash(), signature)).toBe(false);
  });

  const secret = pair.secret();
  it.each([
    ["with a line break after it", `${secret}\n`],
    ["with a space before it", ` ${secret}`],
    ["in quotes", `"${secret}"`],
    ["cut off", secret.slice(0, 50)],
    ["with one letter changed", secret.slice(0, -1) + (secret.endsWith("A") ? "B" : "A")],
    ["in small letters", secret.toLowerCase()],
  ])("does not repeat a broken key in its error: %s", (_, broken) => {
    let message = "";
    try {
      signerFrom(broken, Passphrases.TESTNET);
    } catch (error) {
      message = `${String(error)} ${(error as Error).stack} ${JSON.stringify(error)}`;
    }
    expect(message).not.toBe("");
    expect(message.toUpperCase()).not.toContain(secret.slice(1, 20));
  });
});
