# Deposit SOL to a Specific Validator

This guide shows how to deposit SOL into the TruStake liquid staking vault for a specific validator.

By the end, you'll:

- Understand the whitelist and deposit logic
- Create or reuse an associated TruSOL token account
- Construct and send a Solana transaction to a specific validator

## TL;DR

- **Purpose:** Quickly deposit SOL into the TruStake liquid staking vault for a specific validator.
- **Key Steps:**
  - Verify whitelist eligibility.
  - Create or reuse your TruSOL Associated Token Account.
  - Build and execute a deposit instruction for a specific validator.

## Table of Contents

1. [Understanding TruStake Deposits](#understanding-trustake-deposits)
   - [System Overview](#system-overview)
     - [Whitelist](#1-whitelist)
     - [Token Flow](#2-token-flow)
     - [Associated Token Account](#3-associated-token-account)
   - [Account Structure](#account-structure)
     - [User Accounts](#1-user-accounts)
     - [Pool Accounts](#2-pool-accounts)
     - [Authority Accounts](#3-authority-accounts)
     - [Validator Accounts](#4-validator-accounts)
     - [Transient and Ephemeral Stake Seeds](#5-transient-and-ephemeral-stake-seeds)
2. [Integration Guide](#integration-guide)
   - [Prerequisites](#prerequisites)
   - [Code Example](#code-example)
   - [Implementation Options](#implementation-options)
     - [Anchor Implementation](#anchor-implementation)
     - [Native Implementation](#native-implementation)
   - [Complete Implementation](#complete-implementation)

## Understanding TruStake Deposits

### System Overview

#### 1. Whitelist

⚠️ Only whitelisted Users will be able to deposit

#### 2. Token Flow

- Users deposit SOL → Receive TruSOL tokens
- TruSOL represents your stake pool share
- The amount of TruSOL minted depends on the share price of the pool

#### 3. Associated Token Account

- Each user needs a TruSOL Associated Token Account (ATA)
- If the ATA doesn't exist, it will be created automatically
- This account holds the user's TruSOL tokens

### Account Structure

Required accounts for deposits to a specific validator:

#### 1. User Accounts

- Wallet Account (holds SOL)
- Whitelist PDA (verifies eligibility)
- TruSOL Token Account (receives stake shares)

#### 2. Pool Accounts

- Stake Pool (main contract)
- Pool Reserve (holds staked SOL)
- Pool Mint (TruSOL token mint)

#### 3. Authority Accounts

- Deposit Authority
- Withdraw Authority
- Fee Accounts

#### 4. Validator Accounts

- Validator Vote Account (the validator to deposit to)
- Validator Stake Account (PDA derived from validator vote account)
- Transient Stake Account (PDA derived from validator vote account and a transient stake seed)
- Ephemeral Stake Account (for temporary stake operations, PDA derived from an ephemeral stake seed)

#### 5. Transient and Ephemeral Stake Seeds

The deposit moves SOL to the validator through two stake accounts whose addresses include a `u64` seed chosen by the
caller. The `deposit_to_specific_validator` instruction takes both seeds as arguments, together with the matching
accounts:

- **Transient seed:** while the validator has transient stake in flight (`transient_stake_lamports` is not `0` in the
  stake pool's validator list), you must pass the validator list's `transient_seed_suffix`; the stake pool program
  rejects any other seed with `InvalidSeeds`. Otherwise, pass a fresh random seed.
- **Ephemeral seed:** pass a fresh random seed on every deposit.

Do not use a fixed or predictable seed (such as `0`, or the recorded seed plus one): anyone can fund a predictable
address ahead of time so that the stake pool program can no longer create its stake account there, which blocks the
deposit. Both seeds are 64-bit values, so keep them as `BN` (or `bigint`), never as a JS `number`.

If a transient stake account is created or merged between reading the validator list and the transaction landing, the
deposit fails with `InvalidSeeds`; read the validator list again and rebuild the transaction.

A leftover transient stake account needs one more step. Anyone can run the stake pool's `UpdateValidatorListBalance`
with `no_merge` on a validator whose transient stake was activated (or, after a decrease, deactivated) in an earlier
epoch. The transient stake account then stays unmerged, and the stake pool program refuses to add to it, so deposits to
that validator fail for the rest of the epoch. In that case, send `UpdateValidatorListBalance` with `no_merge` off for
just that validator (it is permissionless) before the deposit, in the same transaction, and pass a fresh random
transient seed, as a merged seed must never be reused. The example scripts do this with `depositTransientSeed` in
[mergeLeftoverTransientInstruction.ts](../utils/mergeLeftoverTransientInstruction.ts).

A transient stake account can be merged when it was last activated (or, after a decrease, deactivated) in an earlier
epoch, and the validator's own stake account is delegated and not deactivating:

```typescript
import {
  StakeProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";

const NOT_DEACTIVATING = "18446744073709551615"; // u64::MAX
const stakePoolProgram = new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");

// The transient stake account at the recorded seed (derived as in Step 2, with
// validator.transient_seed_suffix) and the validator stake account (Step 3)
// validatorVoteAccount: the vote account of the validator you deposit to
const [{ value: transient }, { value: validatorStake }, { epoch }] = await Promise.all([
  connection.getParsedAccountInfo(recordedTransientStakeAccount),
  connection.getParsedAccountInfo(validatorStakeAccount),
  connection.getEpochInfo(),
]);
const transientDelegation = (transient?.data as any)?.parsed?.info?.stake?.delegation;
const validatorDelegation = (validatorStake?.data as any)?.parsed?.info?.stake?.delegation;
const lastChangeEpoch =
  transientDelegation?.deactivationEpoch === NOT_DEACTIVATING
    ? transientDelegation?.activationEpoch
    : transientDelegation?.deactivationEpoch;
const mergeable =
  !new BN(validator.transient_stake_lamports.toString()).isZero() &&
  transientDelegation !== undefined &&
  Number(lastChangeEpoch) < epoch &&
  validatorDelegation?.deactivationEpoch === NOT_DEACTIVATING;

let mergeIx: TransactionInstruction | undefined;
if (mergeable) {
  // start_index is the validator's position in the raw validator list account, counting removed entries; the decoded
  // list drops those, so do not use its index. Entry count: u32 at byte 5; entries: 73 bytes each from byte 9; vote
  // account: byte 41 of an entry
  const validatorListAccount = await connection.getAccountInfo(
    new PublicKey("8M7ZbLikHJdeU6iKzZxWJ8zHy1ozX65Zk2GBVcmFVnXe")
  );
  const list = validatorListAccount!.data;
  let startIndex = -1;
  for (let i = 0; i < list.readUInt32LE(5); i++) {
    const voteStart = 9 + i * 73 + 41;
    if (validatorVoteAccount.toBuffer().equals(list.subarray(voteStart, voteStart + 32))) {
      startIndex = i;
      break;
    }
  }
  if (startIndex === -1) {
    throw new Error(`Validator ${validatorVoteAccount} is not in the stake pool's validator list`);
  }

  // UpdateValidatorListBalance: [6, start_index (u32 LE), no_merge (0 = merge)]
  const data = Buffer.alloc(6);
  data.writeUInt8(6, 0);
  data.writeUInt32LE(startIndex, 1);
  data.writeUInt8(0, 5);
  mergeIx = new TransactionInstruction({
    programId: stakePoolProgram,
    keys: [
      { pubkey: new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM"), isSigner: false, isWritable: false }, // stake pool
      { pubkey: new PublicKey("Gq5an4FHyTght92zUF1RjNoZ8Pms7md7hRfGVHeswZku"), isSigner: false, isWritable: false }, // withdraw authority
      { pubkey: new PublicKey("8M7ZbLikHJdeU6iKzZxWJ8zHy1ozX65Zk2GBVcmFVnXe"), isSigner: false, isWritable: true }, // validator list
      { pubkey: new PublicKey("EDKjf7YhYZyZriHrepRZEXNjwAen9aJwqToiWWqKf9yU"), isSigner: false, isWritable: true }, // reserve
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_STAKE_HISTORY_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: StakeProgram.programId, isSigner: false, isWritable: false },
      { pubkey: validatorStakeAccount, isSigner: false, isWritable: true },
      { pubkey: recordedTransientStakeAccount, isSigner: false, isWritable: true },
    ],
    data,
  });
}
// Send mergeIx (if any) before the deposit instruction, in the same transaction
```

A transient deactivating this epoch (a decrease in flight) cannot be merged yet, and the stake pool program only adds a
deposit to a transient that is activating, so a deposit to that validator fails until the next epoch. Pick another
validator, or retry next epoch.

A validator whose own stake account is deactivating or inactive cannot take a deposit: the Staker rejects it with
`ValidatorStakeNotActive` (error 6014). Skip the merge for such a validator, as the stake program would refuse it.

## Integration Guide

This section explains how to integrate the deposit-to-specific-validator functionality into your application using
either the Anchor or Native implementation.

### Prerequisites

First, set up your development environment:

```bash
# Install dependencies
# `@coral-xyz/anchor` works with only V1 of `@solana/web3.js`

bun add @coral-xyz/anchor@0.28.0 @solana/web3.js@1.87.6 @solana/spl-token@0.3.9
```

Before depositing, ensure you have:

- A Solana wallet with sufficient SOL
- Whitelist approval for your wallet address
- The validator vote account address you want to deposit to

### Code Example

Here's a simple implementation using anchor:

```typescript
import { Keypair, PublicKey } from "@solana/web3.js";
import { depositToSpecificValidator } from "src/scripts/anchor/deposit-to-specific-validator";
import { parseSol } from "src/utils/format";

// Example usage
async function depositSolToValidator(
  userKeypair: Keypair,
  validatorVoteAccount: PublicKey,
  amountInSol: number
) {
  try {
    // Convert SOL to lamports (1 SOL = 1e9 lamports)
    const amountInLamports = parseSol(amountInSol);

    // Execute deposit transaction
    const txHash = await depositToSpecificValidator(
      userKeypair,
      validatorVoteAccount,
      amountInLamports
    );
    console.log("Deposit successful! Transaction hash:", txHash);
    return txHash;
  } catch (error) {
    console.error("Deposit failed:", error);
    throw error;
  }
}

// Call the deposit function
const keypair = // load your whitelisted keypair here
const validatorVoteAccount = new PublicKey("validator_vote_account_address_here");
const txHash = await depositSolToValidator(keypair, validatorVoteAccount, 1.5);
console.log("Example deposit completed:", txHash);
```

### Implementation Options

You can implement the deposit-to-specific-validator functionality using either:

1. [Anchor Implementation](#anchor-implementation) - Recommended for simpler integration
2. [Native Implementation](#native-implementation) - For more control and direct Solana interaction

**Note:** A complete list of addresses for mainnet is available at [addresses.md](./addresses.md).

### Anchor Implementation

The Anchor implementation provides a higher-level abstraction that simplifies the integration process.

#### Step 1: Create/Check TruSOL Token Account

If the user doesn't have a TruSOL Associated Token Account (ATA), create one using the following instruction. If they
already have an ATA, you can **skip** this step and proceed to `Step 2`.

```typescript
// Load the keypair for a whitelisted account
const userKeypair = ...
const poolMint = new PublicKey("6umRHtiuBd1PC6HQhfH9ioNsqY4ihZncZXNPiGu3d3rN");
const userPoolTokenATA = getAssociatedTokenAddressSync(poolMint, userKeypair.publicKey);

// If the ATA doesn't exist then create one
const createAccountIx = createAssociatedTokenAccountInstruction(
  userKeypair.publicKey, // payer
  userPoolTokenATA,
  userKeypair.publicKey, // owner
  poolMint,
);
```

#### Step 2: Pick the Stake Seeds and Derive the Transient and Ephemeral Stake Account PDAs

Pick the transient and ephemeral stake seeds (see
[Transient and Ephemeral Stake Seeds](#5-transient-and-ephemeral-stake-seeds)) and derive the matching stake account
PDAs. Each seed is appended as 8 little-endian bytes. The example scripts do this with the helpers in
[stakeSeeds.ts](../utils/stakeSeeds.ts), [findTransientStakeAccount.ts](../utils/findTransientStakeAccount.ts) and
[findEphemeralStakeAccount.ts](../utils/findEphemeralStakeAccount.ts).

```typescript
import { randomBytes } from "node:crypto";

// The validator's entry in the stake pool's validator list
const validator = ...

// Transient seed: a fresh random seed when a leftover transient is merged first (mergeIx, see section 5) or no
// transient stake is in flight, the recorded seed otherwise
const transientSeed =
  mergeIx || new BN(validator.transient_stake_lamports.toString()).isZero()
    ? new BN(randomBytes(8))
    : new BN(validator.transient_seed_suffix.toString());

// Ephemeral seed: a fresh random seed on every deposit
const ephemeralSeed = new BN(randomBytes(8));

// Derive the transient stake account PDA
const [transientStakeAccount] = PublicKey.findProgramAddressSync(
  [
    Buffer.from("transient"),
    validatorVoteAccount.toBuffer(),
    new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM").toBuffer(),
    transientSeed.toArrayLike(Buffer, "le", 8),
  ],
  new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy")
);

// Derive the ephemeral stake account PDA
const [ephemeralStakeAccount] = PublicKey.findProgramAddressSync(
  [
    Buffer.from("ephemeral"),
    new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM").toBuffer(),
    ephemeralSeed.toArrayLike(Buffer, "le", 8),
  ],
  new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy")
);
```

#### Step 3: Derive the Validator Stake Account PDA

Derive the validator stake account PDA. The stake pool stores a seed for each validator in its validator list
(`validator_seed_suffix`, see [decodeValidatorListAccount.ts](../utils/decodeValidatorListAccount.ts) for how to read
it). The seed is a u32: a seed of `0` adds no seed bytes, and any other value is appended as 4 little-endian bytes.

```typescript
// The validator's validator_seed_suffix from the stake pool's validator list
const validatorSeed = validator.validator_seed_suffix;

// Derive the validator stake account PDA
const seeds = [
  validatorVoteAccount.toBuffer(),
  new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM").toBuffer(),
];
if (validatorSeed !== 0) {
  seeds.push(new BN(validatorSeed).toArrayLike(Buffer, "le", 4));
}
const [validatorStakeAccount] = PublicKey.findProgramAddressSync(
  seeds,
  new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy")
);
```

#### Step 4: Build Anchor Deposit to Specific Validator Instruction

The `deposit_to_specific_validator` instruction takes the amount and the two seeds from Step 2, and requires these
accounts:

```typescript
const depositIx = await program.methods
  .depositToSpecificValidator(amount, transientSeed, ephemeralSeed)
  .accounts({
    // === User Accounts ===
    user: userKeypair.publicKey,
    userPoolTokenAccount: userPoolTokenATA,

    // === Stake Accounts ===
    ephemeralStakeAccount: ephemeralStakeAccount,
    transientStakeAccount: transientStakeAccount,
    validatorStakeAccount: validatorStakeAccount,

    // === Validator Accounts ===
    validatorVoteAccount: validatorVoteAccount,
    validatorList: new PublicKey("8M7ZbLikHJdeU6iKzZxWJ8zHy1ozX65Zk2GBVcmFVnXe"),

    // === Pool Accounts ===
    stakePool: new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM"),
    poolReserve: new PublicKey("EDKjf7YhYZyZriHrepRZEXNjwAen9aJwqToiWWqKf9yU"),
    poolMint: new PublicKey("6umRHtiuBd1PC6HQhfH9ioNsqY4ihZncZXNPiGu3d3rN"),

    // === Authority Accounts ===
    depositAuthority: new PublicKey("BLTSuAqaoaUUjLRVdanFXGBi2fef5pwhKN23kCMVgX2T"),
    withdrawAuthority: new PublicKey("Gq5an4FHyTght92zUF1RjNoZ8Pms7md7hRfGVHeswZku"),

    // === Fee Accounts ===
    feeTokenAccount: new PublicKey("5aiXfi3RnfXY3FKEQXPtLXxTC7DA3xn2NZPcQvhRPtod"),
    referralFeeTokenAccount: new PublicKey("5aiXfi3RnfXY3FKEQXPtLXxTC7DA3xn2NZPcQvhRPtod"),

    // === Program Accounts ===
    program: new PublicKey("6EZAJVrNQdnBJU6ULxXSDaEoK6fN7C3iXTCkZKRWDdGM"),
  })
  .instruction();
```

### Native Implementation

The Native implementation provides direct control over the Solana transaction structure and is useful when you need more
fine-grained control.

#### Step 1: Create Whitelist PDA

To interact with the deposit functionality, first create a user whitelist PDA:

```typescript
const stakerProgramId = new PublicKey("6EZAJVrNQdnBJU6ULxXSDaEoK6fN7C3iXTCkZKRWDdGM");

// Load the keypair for a whitelisted account
const userKeypair = ...

// Generate the whitelist PDA for the user
const [userWhitelistPDA] = PublicKey.findProgramAddressSync(
  [Buffer.from("user"), userKeypair.publicKey.toBuffer()],
  stakerProgramId,
);
```

#### Step 2: Pick the Stake Seeds and Derive the Transient and Ephemeral Stake Account PDAs

Pick the transient and ephemeral stake seeds (see
[Transient and Ephemeral Stake Seeds](#5-transient-and-ephemeral-stake-seeds)) and derive the matching stake account
PDAs. Each seed is appended as 8 little-endian bytes. The example scripts do this with the helpers in
[stakeSeeds.ts](../utils/stakeSeeds.ts), [findTransientStakeAccount.ts](../utils/findTransientStakeAccount.ts) and
[findEphemeralStakeAccount.ts](../utils/findEphemeralStakeAccount.ts).

```typescript
import { randomBytes } from "node:crypto";

// The validator's entry in the stake pool's validator list
const validator = ...

// Transient seed: a fresh random seed when a leftover transient is merged first (mergeIx, see section 5) or no
// transient stake is in flight, the recorded seed otherwise
const transientSeed =
  mergeIx || new BN(validator.transient_stake_lamports.toString()).isZero()
    ? new BN(randomBytes(8))
    : new BN(validator.transient_seed_suffix.toString());

// Ephemeral seed: a fresh random seed on every deposit
const ephemeralSeed = new BN(randomBytes(8));

// Derive the transient stake account PDA
const [transientStakeAccount] = PublicKey.findProgramAddressSync(
  [
    Buffer.from("transient"),
    validatorVoteAccount.toBuffer(),
    new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM").toBuffer(),
    transientSeed.toArrayLike(Buffer, "le", 8),
  ],
  new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy")
);

// Derive the ephemeral stake account PDA
const [ephemeralStakeAccount] = PublicKey.findProgramAddressSync(
  [
    Buffer.from("ephemeral"),
    new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM").toBuffer(),
    ephemeralSeed.toArrayLike(Buffer, "le", 8),
  ],
  new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy")
);
```

#### Step 3: Derive the Validator Stake Account PDA

Derive the validator stake account PDA. The stake pool stores a seed for each validator in its validator list
(`validator_seed_suffix`, see [decodeValidatorListAccount.ts](../utils/decodeValidatorListAccount.ts) for how to read
it). The seed is a u32: a seed of `0` adds no seed bytes, and any other value is appended as 4 little-endian bytes.

```typescript
// The validator's validator_seed_suffix from the stake pool's validator list
const validatorSeed = validator.validator_seed_suffix;

// Derive the validator stake account PDA
const seeds = [
  validatorVoteAccount.toBuffer(),
  new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM").toBuffer(),
];
if (validatorSeed !== 0) {
  seeds.push(new BN(validatorSeed).toArrayLike(Buffer, "le", 4));
}
const [validatorStakeAccount] = PublicKey.findProgramAddressSync(
  seeds,
  new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy")
);
```

#### Step 4: Create/Check TruSOL Token Account

If the user doesn't have a TruSOL Associated Token Account (ATA), create one using the following instruction. If they
already have an ATA, you can **skip** this step and proceed to `Step 5`.

```typescript
// Load the keypair for a whitelisted account
const userKeypair = ...
const poolMint = new PublicKey("6umRHtiuBd1PC6HQhfH9ioNsqY4ihZncZXNPiGu3d3rN");
const userPoolTokenATA = getAssociatedTokenAddressSync(poolMint, userKeypair.publicKey);

// If the ATA doesn't exist then create one
const createAccountIx = createAssociatedTokenAccountInstruction(
  userKeypair.publicKey, // payer
  userPoolTokenATA,
  userKeypair.publicKey, // owner
  poolMint,
);
```

#### Step 5: Build Native Deposit to Specific Validator Instruction

The native implementation requires more explicit account definitions. The instruction data is the 8-byte instruction
discriminator followed by `amount`, `transient_seed` and `ephemeral_seed`, each a `u64` in little-endian (32 bytes in
total, see [DepositToSpecificValidatorInstruction](../types/index.ts)):

```typescript
const depositIx = new TransactionInstruction({
  keys: [
    {
      pubkey: userKeypair.publicKey, // The user
      isWritable: true,
      isSigner: true,
    },
    {
      pubkey: userWhitelistPDA, // Generated per user
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("EXcdEB4Sy1ikfsXDdLRK9h8ZjgT6pyhq1o98RM7eeYr"), // ACCESS_PDA
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("3Gu6VvL43rRGUodheyitHuYGqsT7qLkuYjwjwC9V2mTU"), // STAKER_AUTHORITY
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM"), // STAKE_POOL_ACCOUNT
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("BLTSuAqaoaUUjLRVdanFXGBi2fef5pwhKN23kCMVgX2T"), // DEPOSIT_AUTHORITY
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("Gq5an4FHyTght92zUF1RjNoZ8Pms7md7hRfGVHeswZku"), // WITHDRAW_AUTHORITY
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("EDKjf7YhYZyZriHrepRZEXNjwAen9aJwqToiWWqKf9yU"), // POOL_RESERVE
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: userPoolTokenATA, // Generated per user
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("5aiXfi3RnfXY3FKEQXPtLXxTC7DA3xn2NZPcQvhRPtod"), // MANAGER_FEE_ACCOUNT
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("6umRHtiuBd1PC6HQhfH9ioNsqY4ihZncZXNPiGu3d3rN"), // POOL_MINT
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("5aiXfi3RnfXY3FKEQXPtLXxTC7DA3xn2NZPcQvhRPtod"), // MANAGER_FEE_ACCOUNT
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), // TOKEN_PROGRAM_ID
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("8M7ZbLikHJdeU6iKzZxWJ8zHy1ozX65Zk2GBVcmFVnXe"), // STAKE_POOL_VALIDATOR_LIST
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: ephemeralStakeAccount, // Derived from the ephemeral seed
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: transientStakeAccount, // Derived from the validator vote account and the transient seed
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: validatorStakeAccount, // Generated per validator vote account
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: validatorVoteAccount, // The validator vote account
      isWritable: true,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("SysvarC1ock11111111111111111111111111111111"), // CLOCK_SYSVAR
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("SysvarStakeHistory1111111111111111111111111"), // STAKE_HISTORY_SYSVAR
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("StakeConfig11111111111111111111111111111111"), // STAKE_CONFIG_SYSVAR
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("Stake11111111111111111111111111111111111111"), // STAKE_PROGRAM_ID
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy"), // STAKE_POOL_PROGRAM_ID
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("11111111111111111111111111111111"), // SYSTEM_PROGRAM_ID
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("7HUhwJvRThjcbBme9fhdvbqyvfZ5MhZGuxm5hEkZFLhY"), // EVENT_AUTHORITY
      isWritable: false,
      isSigner: false,
    },
    {
      pubkey: new PublicKey("6EZAJVrNQdnBJU6ULxXSDaEoK6fN7C3iXTCkZKRWDdGM"), // STAKER_PROGRAM_ID
      isWritable: false,
      isSigner: false,
    },
  ],
  programId: new PublicKey("6EZAJVrNQdnBJU6ULxXSDaEoK6fN7C3iXTCkZKRWDdGM"), // STAKER_PROGRAM_ID
  data: new DepositToSpecificValidatorInstruction(amount, transientSeed, ephemeralSeed).toBuffer(),
});
```

### Complete Implementation

For complete implementations including error handling, ATA creation, and transaction building, see:

- Anchor implementation: [deposit-to-specific-validator.ts](../scripts/anchor/deposit-to-specific-validator.ts)
- Native implementation: [deposit-to-specific-validator.ts](../scripts/native/deposit-to-specific-validator.ts)
