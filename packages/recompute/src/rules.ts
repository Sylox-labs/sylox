/**
 * The rules that turn one hour of raw readings into the numbers Sylox
 * posts. They live in one place so the program that posts and anyone
 * checking it use the same ones.
 */

/** The contract's hour: unix time divided by this. */
export const HOUR_SECS = 3600;

/** The price feed gives one reading every five minutes. */
export const READING_SECS = 300;
export const READINGS_PER_HOUR = HOUR_SECS / READING_SECS;

/**
 * An hour needs this many good readings. Losing any 3 of the 12 moved the
 * hour's average by at most 0.008% over a week of real readings. The
 * contract asks for the same share when it builds an hour itself.
 */
export const MIN_GOOD_READINGS = 9;

/** A reading that reached the ledger later than this is not used. In a normal week they take 26 to 44 seconds. */
export const MAX_LANDING_SECS = 120;

/** One, in the contract's fixed point. Ratios and token amounts use the same scale. */
export const SCALE = 10_000_000n;

/** The contract refuses a price above 2. */
export const MAX_PEG_RATIO = 2n * SCALE;

/**
 * How much of the token a pool can take before its own price falls 2%, as
 * a share of the pool's token side: 1 / sqrt(0.98) - 1. In a pool where
 * the two sides multiply to a constant, the price falls 2% when the token
 * side has grown by that much. Written out as a whole number over 10^16,
 * so every machine gets the same answer.
 */
export const SELLABLE_NUMERATOR = 101_525_445_522_107n;
export const SELLABLE_DENOMINATOR = 10_000_000_000_000_000n;

/**
 * Supply may move this much with no issuing or redeeming to explain it, in
 * hundredths of a percent of supply. It does move: the ledger's own total
 * leaves out contract balances whose storage time has run out, and counts
 * them again when they come back. The largest seen would move it 0.24%.
 */
export const MAX_UNEXPLAINED_SUPPLY_BPS = 50n;

export const BPS = 10_000n;
