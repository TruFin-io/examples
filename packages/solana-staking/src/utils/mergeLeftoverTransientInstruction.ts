import { BN } from "@coral-xyz/anchor";
import { StakePoolInstruction } from "@solana/spl-stake-pool";
import { AccountInfo, ParsedAccountData, PublicKey, TransactionInstruction } from "@solana/web3.js";

import * as constants from "./constants";
import { findTransientStakeAccount } from "./findTransientStakeAccount";
import { findValidatorStakeAccount } from "./findValidatorStakeAccount";
import { getConnection } from "./getConnection";
import { ValidatorStakeInfo } from "./stake-pool/types";
import { randomStakeSeed, recordedTransientStakeSeed, transientStakeSeedFor } from "./stakeSeeds";

// The stake program's deactivation epoch for stake that is not deactivating (u64::MAX)
const NOT_DEACTIVATING = "18446744073709551615";

// Validator list layout: a 5-byte header and a 4-byte vec length, then 73-byte entries with the vote account at byte 41
const VALIDATOR_LIST_ENTRIES_OFFSET = 9;
const VALIDATOR_STAKE_INFO_SIZE = 73;
const VOTE_ACCOUNT_OFFSET = 41;

/**
 * Returns the transient stake seed for a deposit to a specific validator, and the merge instruction to send before the
 * deposit when the validator has a leftover transient stake account.
 *
 * A merge empties the recorded transient seed's address, and a merged seed must never be reused, so with a merge the
 * seed is a fresh random one. Without a merge it is `transientStakeSeedFor(validator)`.
 *
 * @param validator - The validator's entry in the stake pool's validator list
 * @returns The transient stake seed, and the merge instruction if one is needed
 */
export async function depositTransientSeed(
  validator: ValidatorStakeInfo
): Promise<{ transientSeed: BN; mergeIx?: TransactionInstruction }> {
  const mergeIx = await mergeLeftoverTransientInstruction(validator);
  return mergeIx ? { transientSeed: randomStakeSeed(), mergeIx } : { transientSeed: transientStakeSeedFor(validator) };
}

/**
 * Returns an instruction that merges a validator's leftover transient stake account, or `undefined` if there is none.
 *
 * Anyone can run the stake pool's `UpdateValidatorListBalance` with `no_merge` on a validator whose transient stake was
 * activated (or, after a decrease, deactivated) in an earlier epoch. The validator then counts as updated for the epoch
 * with its transient stake account unmerged, and the stake pool program refuses to add to a transient that is not
 * activating this epoch, so deposits to that validator fail for the rest of the epoch. The same permissionless
 * instruction with `no_merge` off, for just that validator, merges it: send it before the deposit, in the same
 * transaction.
 *
 * A validator whose own stake account is deactivating or inactive gets no merge: the stake program would refuse it,
 * and the Staker rejects the deposit with `ValidatorStakeNotActive` (6014).
 *
 * The merge empties the recorded transient seed's address, and a merged seed must never be reused: when this returns
 * an instruction, deposit with a fresh random transient seed. `depositTransientSeed` returns both.
 *
 * @param validator - The validator's entry in the stake pool's validator list
 * @returns The merge instruction, or `undefined` if the validator has no transient stake that can be merged now
 */
export async function mergeLeftoverTransientInstruction(
  validator: ValidatorStakeInfo
): Promise<TransactionInstruction | undefined> {
  if (new BN(validator.transient_stake_lamports.toString()).isZero()) {
    return undefined;
  }

  const connection = getConnection();
  const voteAccount = validator.vote_account_address as PublicKey;
  const validatorStakeAccount = findValidatorStakeAccount(voteAccount, validator.validator_seed_suffix);
  const transientStakeAccount = findTransientStakeAccount(voteAccount, recordedTransientStakeSeed(validator));
  const [{ value: transient }, { value: validatorStake }, { epoch }, validatorListAccount] = await Promise.all([
    connection.getParsedAccountInfo(transientStakeAccount),
    connection.getParsedAccountInfo(validatorStakeAccount),
    connection.getEpochInfo(),
    connection.getAccountInfo(constants.STAKE_POOL_VALIDATOR_LIST),
  ]);
  const delegation = stakeDelegation(transient);
  if (!delegation) {
    return undefined;
  }

  // A transient activating this epoch is still in flight: the deposit adds to it at the recorded seed. One deactivating
  // this epoch (a decrease in flight) can't be merged yet, and the stake pool program only adds to a transient that is
  // activating, so a deposit to that validator fails until the next epoch.
  const lastChangeEpoch =
    delegation.deactivationEpoch === NOT_DEACTIVATING ? delegation.activationEpoch : delegation.deactivationEpoch;
  if (Number(lastChangeEpoch) >= epoch) {
    return undefined;
  }

  // The stake program only merges into a validator stake that is delegated and not deactivating
  if (stakeDelegation(validatorStake)?.deactivationEpoch !== NOT_DEACTIVATING) {
    return undefined;
  }

  // The stake pool program reads start_index as the position in the on-chain list, removed entries included, and skips
  // a pair that does not match its entry without an error
  const startIndex = onChainValidatorIndex(validatorListAccount?.data, voteAccount);
  if (startIndex === -1) {
    throw new Error(`Validator ${voteAccount} is not in the stake pool's validator list`);
  }

  const ix = StakePoolInstruction.updateValidatorListBalance({
    stakePool: constants.STAKE_POOL_ACCOUNT,
    withdrawAuthority: constants.WITHDRAW_AUTHORITY,
    validatorList: constants.STAKE_POOL_VALIDATOR_LIST,
    reserveStake: constants.POOL_RESERVE,
    validatorAndTransientStakePairs: [validatorStakeAccount, transientStakeAccount],
    startIndex,
    noMerge: false,
  });
  // @solana/spl-stake-pool always targets the mainnet stake pool program; use the one the PDAs above are derived from
  ix.programId = constants.STAKE_POOL_PROGRAM_ID;
  return ix;
}

// The validator's position in the raw validator list account, or -1 if it is not there
function onChainValidatorIndex(data: Buffer | undefined, voteAccount: PublicKey): number {
  if (!data) {
    return -1;
  }
  const count = data.readUInt32LE(VALIDATOR_LIST_ENTRIES_OFFSET - 4);
  for (let i = 0; i < count; i++) {
    const start = VALIDATOR_LIST_ENTRIES_OFFSET + i * VALIDATOR_STAKE_INFO_SIZE + VOTE_ACCOUNT_OFFSET;
    if (voteAccount.toBuffer().equals(data.subarray(start, start + 32))) {
      return i;
    }
  }
  return -1;
}

// The delegation of a parsed stake account, or `undefined` if the account is missing or not delegated
function stakeDelegation(
  account: AccountInfo<Buffer | ParsedAccountData> | null
): { activationEpoch: string; deactivationEpoch: string } | undefined {
  const data = account?.data;
  return data && "parsed" in data ? data.parsed.info?.stake?.delegation : undefined;
}
