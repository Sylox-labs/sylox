import { describe, expect, it } from "vitest";
import { cursorBefore, ledger, ledgerInCursor, seconds, understand, units } from "./answers.js";
import { ServerProblem } from "./net.js";

const SERVER = { name: "horizon.example", url: "https://horizon.example" };

/** Values of the wrong kind, which no reader may turn into a number. */
const WRONG_KINDS: [string, unknown][] = [
  ["undefined", undefined],
  ["null", null],
  ["true", true],
  ["an empty text", ""],
  ["an object", {}],
  ["a list", [1]],
  ["NaN", NaN],
];

describe("ledger", () => {
  it.each([1, 2, 6_513_747, 4_294_967_295, Number.MAX_SAFE_INTEGER])("takes %d", (value) => {
    expect(ledger(value)).toBe(value);
  });

  it.each([
    ["zero", 0],
    ["a number below zero", -1],
    ["half a ledger", 1.5],
    ["infinity", Infinity],
    ["a number too large to be exact", Number.MAX_SAFE_INTEGER + 1],
    ["a number written as a text", "6513747"],
    ["a big whole number", 6_513_747n],
    ...WRONG_KINDS,
  ])("refuses %s", (_name, value) => {
    expect(() => ledger(value)).toThrow("not a ledger number");
  });
});

describe("seconds", () => {
  it.each([
    ["2026-12-30T00:00:32Z", 1_798_588_832],
    ["2026-12-30T01:00:32+01:00", 1_798_588_832],
    ["2026-12-30T00:00:32.000Z", 1_798_588_832],
    // A part of a second never rounds up, so that a ledger cannot move into the next hour.
    ["2026-12-30T00:59:59.999Z", 1_798_592_399],
    ["1970-01-01T00:00:00Z", 0],
  ])("reads %s", (value, expected) => {
    expect(seconds(value)).toBe(expected);
  });

  it.each([
    ["a word", "yesterday"],
    ["a month that does not exist", "2026-13-01T00:00:00Z"],
    ["unix seconds", 1_798_588_832],
    ["unix seconds as a text", "1798588832"],
    ["a date", new Date(0)],
    ...WRONG_KINDS,
  ])("refuses %s", (_name, value) => {
    expect(() => seconds(value)).toThrow("not a time");
  });
});

describe("units", () => {
  it.each([
    ["0.0000000", 0n],
    ["0.0000001", 1n],
    ["0.1000000", 1_000_000n],
    ["1.0000000", 10_000_000n],
    ["12.5000000", 125_000_000n],
    ["144691361.6215041", 1_446_913_616_215_041n],
    // The most a classic balance can be, and far more than a number can hold exactly.
    ["922337203685.4775807", 9_223_372_036_854_775_807n],
    ["170141183460469231731687303715.8841057", 1_701_411_834_604_692_317_316_873_037_158_841_057n],
  ])("reads %s", (value, expected) => {
    expect(units(value)).toBe(expected);
  });

  it.each([
    ["no point", "12"],
    ["six decimals", "12.500000"],
    ["eight decimals", "12.50000000"],
    ["nothing before the point", ".5000000"],
    ["nothing after the point", "12."],
    ["a minus", "-12.5000000"],
    ["a plus", "+12.5000000"],
    ["commas", "1,000.0000000"],
    ["a comma for the point", "12,5000000"],
    ["a space before", " 12.5000000"],
    ["a space after", "12.5000000 "],
    ["a line end after", "12.5000000\n"],
    ["an exponent", "1.25e+0000001"],
    ["two points", "1.2.5000000"],
    ["a number", 12.5],
    ["a big whole number", 125_000_000n],
    ...WRONG_KINDS,
  ])("refuses %s", (_name, value) => {
    expect(() => units(value)).toThrow("not an amount");
  });
});

describe("ledgerInCursor", () => {
  it.each([
    ["a ledger's own cursor", "27976330339418112", 6_513_747],
    ["an effect", "27976214375309313-3", 6_513_720],
    ["an event, with zeros in front", "0027973268028018688-0000000000", 6_513_034],
    ["the end of a search through events", "0027982240214417407-4294967295", 6_515_122],
    ["the last place of a ledger", "27976334634385407", 6_513_747],
    ["the first place of the next one", "27976334634385408", 6_513_748],
    ["the start of the list", "0", 0],
  ])("reads the ledger of %s", (_name, cursor, expected) => {
    expect(ledgerInCursor(cursor)).toBe(expected);
  });

  it.each([["a word", "now"], ["a minus", "-5"], ["a number", 27_976_330_339_418_112], ...WRONG_KINDS])("refuses %s", (_name, value) => {
    expect(() => ledgerInCursor(value)).toThrow("not a cursor");
  });
});

describe("cursorBefore", () => {
  it("gives the number a real server has for that ledger", () => {
    expect(cursorBefore(6_513_747)).toBe("27976330339418112");
  });

  it.each([1, 2, 6_513_747, 4_294_967_295])("is exact for ledger %d, and ledgerInCursor finds it again", (sequence) => {
    expect(BigInt(cursorBefore(sequence))).toBe(BigInt(sequence) * 4_294_967_296n);
    expect(ledgerInCursor(cursorBefore(sequence))).toBe(sequence);
  });
});

describe("understand", () => {
  const thrownBy = (read: () => unknown): unknown => {
    try {
      return { gave: understand(SERVER, "the supply", read) };
    } catch (error) {
      return error;
    }
  };

  it("gives back what was read, even when it is nothing", () => {
    expect(thrownBy(() => 0n)).toEqual({ gave: 0n });
    expect(thrownBy(() => null)).toEqual({ gave: null });
  });

  it.each([
    ["a value a reader refuses", () => units("a lot")],
    ["a field of something that is not there", () => (null as unknown as { records: unknown }).records],
    [
      "something thrown that is not an error",
      () => {
        throw "a text";
      },
    ],
  ])("blames the server for %s", (_name, read) => {
    const error = thrownBy(read);
    expect(error).toBeInstanceOf(ServerProblem);
    expect((error as ServerProblem).message).toBe("horizon.example gave an answer about the supply that could not be read");
  });

  it("leaves a problem that already has its own words as it is", () => {
    const problem = new ServerProblem(SERVER, "is not on testnet");
    expect(
      thrownBy(() => {
        throw problem;
      }),
    ).toBe(problem);
  });
});
