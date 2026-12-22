# Holder rewards

Holder rewards live in the vault package (`blast_vault::holder_rewards`,
contracts ADR 0137). Every launch and every presale migrates into a
`vault::Vault<Meme, Quote>`; each fee collection credits the sale's
`HolderRewards` fee-split route to the vault's rewards balances, in Meme and in
Quote. Presale vaults pay Meme too. A Blast administrator holding
`blast_core::blast_domain::RewardsAdmin` schedules a Merkle allocation of those
funds on the vault; once the vault's round notice has passed (two hours from
vault creation), anyone publishes it as a shared `Round`, and anyone can relay
a proof. Each leaf pays its committed beneficiary once.

`@interest-protocol/blast-sdk/holder-rewards` supplies integer holder
accounting, Merkle manifests, and `holderRewardsOperator`: the index, prepare,
publish, advance, and relay workflow over a `HolderRewardsStore` that you
supply. Round reads and builders are the vault package's: `getVault`,
`getRound`, `getVaultPackageVersion`, `assertRoundMatchesManifest`,
`pendingRewardAllocations`, and `VaultTransactions.scheduleProvenRound`
(`scheduleRound` on vault version 1), `publishRound` (permissionless),
`scheduleAndPublishProvenRound` (`scheduleAndPublishRound` on version 1; one
PTB, only at a zero round notice), `cancelRound`, the `*RoundDelay` builders,
`claimRewards`, `settleGasReserve` and `closeRound`. The Node operator is `npm run holder-rewards -- <command> ...`
from this repository; it runs the same workflow over a file store
(`operator/`).

## Rounds

Scheduling and `publish_round` require the vault's next round number, a
checkpoint interval that starts at or after the previous round's end, a 32-byte
root and manifest digest, 1 to 65,536 leaves, and a nonzero budget within the
vault's unreserved rewards; the gas reserve is at most 10% of the round's
Quote. Publication reserves that budget into the `Round`.

The tree a root commits follows the vault package's live version
(`PackageVersion<BLAST_VAULT_PACKAGE>.version`, read with
`getVaultPackageVersion`). `rewardManifestVersion(version)` names the manifest
version to build, and `buildRewardManifest` takes it as `version`; it has no
default.

| Vault package version | Manifest `version` | Leaf domain | Tree | Schedule call | Proof entries |
| --- | --- | --- | --- | --- | --- |
| 1 | 2 | `blast-holder-rewards-v2` | Plain Merkle | `schedule_round` | 32-byte siblings |
| 2 and later | 3 | `blast-holder-rewards-v3` | Merkle-sum (`blast_vault::reward_tree`) | `schedule_proven_round` | 48-byte entries |

In both, a leaf is `merkle::leaf(domain, bcs(vault ID, round, index,
beneficiary, meme, quote))` = Blake2b-256 of `0x00 || domain || payload`.

- **Plain Merkle (manifest version 2).** Internal nodes hash
  `0x01 || left || right`, and a lone last node pairs with itself. The root
  commits no totals.
- **Merkle-sum (manifest version 3).** A node's entry is 48 bytes: its 32-byte
  digest, then the Meme and the Quote allocated below it, each a little-endian
  u64. A parent's digest hashes `0x01 || left entry || right entry`, and its
  amounts are its children's sums. A node without a right neighbour pairs with
  48 zero bytes. The root is the top node's 32-byte digest.
  `schedule_proven_round` takes the last leaf (index `leafCount - 1`) and its
  proof, and aborts (`round_mismatch`) unless the root commits exactly the
  stated leaf count, Meme and Quote, so a published round can always pay every
  leaf.

From version 2, `schedule_round` always aborts (`unproven_round`), and a round
version 1 left scheduled cannot be published: schedule it again as a
Merkle-sum round. A published round keeps the tree it was published with. A
round with a `holder_rewards::SumTreeKey` field (`RoundState.sumTree`) verifies
version 3 leaves with 48-byte entries. A round version 1 published has no such
field and keeps verifying version 2 leaves with 32-byte siblings, also after
the upgrade. `assertRoundMatchesManifest` rejects a manifest of the other
version.

`buildRewardManifest` reproduces the contracts' vectors byte for byte:
`contracts/docs/vectors/holder-rewards.json` (version 3) and
`contracts/docs/vectors/holder-rewards-v2.json` (version 2). The manifest
digest covers the allocations, not their tree, so both versions of one
allocation share a digest and differ in root.

```ts
const vaults = new VaultTransactions(vaultDeployment(blast));
const packageVersion = await getVaultPackageVersion(client, vaultDeployment(blast));
const manifest = buildRewardManifest({
  version: rewardManifestVersion(packageVersion.version), // 3 from vault version 2
  vaultId,
  number: vault.nextRound,
  startCheckpoint,
  endCheckpoint,
  allocations,
});
const last = manifest.allocations.at(-1); // the leaf `schedule_proven_round` opens
const schedule = vaults.scheduleProvenRound({
  memeType,
  quoteType,
  vault, // the shared Vault
  adminCapId, // holds RewardsAdmin
  number: BigInt(manifest.number),
  startCheckpoint: BigInt(manifest.startCheckpoint),
  endCheckpoint: BigInt(manifest.endCheckpoint),
  root: fromHex(manifest.root),
  manifestDigest: fromHex(manifest.manifestDigest),
  leafCount: BigInt(manifest.allocations.length),
  memeAmount: BigInt(manifest.memeAmount),
  quoteAmount: BigInt(manifest.quoteAmount),
  gasReserveAmount: 0n, // at most 10% of the round's Quote
  claimWindowDurationMs: 604_800_000n, // claims stay open seven days from publication
  expectedTreasury, // the core Treasury's destination
  lastLeaf: {
    beneficiary: last.beneficiary,
    memeAmount: BigInt(last.memeAmount),
    quoteAmount: BigInt(last.quoteAmount),
    proof: last.proof.map((entry) => fromHex(entry)), // 48-byte entries
  },
});
// On vault version 1, build `version: 2` and call `vaults.scheduleRound` with
// the same terms and no `lastLeaf`.
// After the vault's round notice, anyone publishes it.
const publish = vaults.publishRound({ memeType, quoteType, vault });
// Validate the public manifest before relaying its proofs.
validateRewardManifest(manifest);
const relay = vaults.claimRewards({
  memeType,
  quoteType,
  round, // the shared Round
  // `getRound` reads the round's tree; a manifest of the other version throws here.
  leaves: pendingRewardAllocations(roundState, manifest).map((leaf) => ({
    index: BigInt(leaf.index),
    beneficiary: leaf.beneficiary,
    memeAmount: BigInt(leaf.memeAmount),
    quoteAmount: BigInt(leaf.quoteAmount),
    proof: leaf.proof.map((sibling) => fromHex(sibling)),
  })),
});
```

## Paged construction

For large allocations, `allocateHolderRewardPage` divides every wallet's weight
by the same frozen global weight, for both the Meme and the Quote budget. Supply
distinct qualifying wallets in canonical address order and carry each result's
`lastAddress` into the next page. Count qualifying wallets before atomic-unit
flooring, sum `pageWeight` to check complete global coverage, and sum
`memeAllocated` and `quoteAllocated` to calculate holder-owned dust. This helper
applies no pricing or eligibility policy.

`buildRewardManifestPages` consumes a `RewardManifestPageStore` with bounded
allocation, Merkle-hash and proof reads/writes. It takes the same `version`
and preserves the BCS digest, leaf domain, positional indices and odd-node
pairing byte for byte. A stored hash is one tree node as hex: a 32-byte digest
(64 characters) in a version 2 manifest, a 48-byte entry (96 characters) in a
version 3 manifest, and proof entries have the same lengths. A store must not
assume 64 characters, and one output namespace holds one version. The caller
selects a positive bounded `pageSize`; the 65,536 positive-leaf limit still
applies. Every output page is read back, every proof is checked against the
root, and the function returns a `RewardManifestSummary` only after all pages
complete. Working memory grows with the selected page size and proof depth
rather than all beneficiaries.

The store must bind one immutable allocation snapshot and output namespace,
reject overwrites with different content, and resolve writes only after
durability. Repeating construction after a crash replays identical writes.
Snapshot identity, hashes, durable progress, locks and readiness evidence belong
to the caller's persistence layer. Keep proofs publicly available through a
paged endpoint; a summary alone cannot recover them.
`validateRewardManifestSummary` checks a summary's canonical fields, bounded
leaf count, positive funding and digest lengths; it cannot prove allocations or
eligibility, so require complete durable construction evidence before signing.
`verifyRewardSummaryProof` checks an individual proof against that commitment;
a version 3 proof must also add up to the summary's Meme and Quote. To schedule
from a summary, read the last leaf (index `leafCount - 1`) and its proof back
from the proof store for `scheduleProvenRound`.

## Operator configuration

Create a JSON config outside the public artifacts:

```json
{
  "grpcUrl": "https://YOUR-ARCHIVAL-SUI-GRPC-ENDPOINT",
  "network": "mainnet",
  "chainId": "EXPECTED-GENESIS-DIGEST",
  "vault": {
    "packageId": "0xCALLABLE_VAULT_PACKAGE",
    "originalPackageId": "0xORIGINAL_VAULT_PACKAGE",
    "registry": { "objectId": "0x...", "initialSharedVersion": "1" },
    "packageVersion": { "objectId": "0x...", "initialSharedVersion": "1" },
    "packageAdmin": { "objectId": "0x...", "initialSharedVersion": "1" },
    "core": {
      "packageId": "0xBLAST_CORE",
      "originalPackageId": "0xBLAST_CORE",
      "treasury": { "objectId": "0x...", "initialSharedVersion": "1" }
    },
    "admin": {
      "packageId": "0xBLAST_ADMIN",
      "acl": { "objectId": "0xBLAST_ACL", "initialSharedVersion": "1" }
    }
  },
  "vaultId": "0xVERIFIED_VAULT",
  "adminCapId": "0xBLAST_ADMIN_CAP_WITH_REWARDS_ADMIN",
  "claimWindowMs": "604800000",
  "gasReserveAmount": "0",
  "expectedTreasury": "0xVERIFIED_BLAST_TREASURY",
  "sender": "0xADMIN_MULTISIG",
  "excludedAddresses": []
}
```

`vault` is the call-ready `VaultDeployment` (`vaultDeployment(blast)` produces
it from a registered release). The vault ID must come from verified migration
history (`VaultCreated`) or `vaultId`. `adminCapId`, `claimWindowMs`,
`gasReserveAmount` (zero disables reimbursement), `expectedTreasury` and
`sender` are needed only for `publish-tx`; a changed core treasury aborts
publication before funds move. The provider must serve checkpoints back to
coin-package creation and the vault's initial shared object version. The
operator checks genesis, checkpoint ordering and digest continuity, transaction
completeness, timestamps, and nonnegative balances. It trusts the provider's
derived balance changes; it does not independently verify checkpoint
signatures or reconstruct every object effect.

## Account, publish, pay

In these examples `config.json` is configuration and `operator-data` is private
working state. All transaction files contain `{ "transaction": "..." }` where
the string is `Transaction.toJSON()`; restore with `Transaction.from(...)` in
your normal signing or multisig workflow. No private publishing key is loaded
by the CLI.

```sh
npm run holder-rewards -- inspect --config config.json --dir operator-data
npm run holder-rewards -- index --config config.json --dir operator-data --until 123456
npm run holder-rewards -- prepare --config config.json --dir operator-data
npm run holder-rewards -- publish-tx --config config.json --dir operator-data
# Review accounting; make the manifest public; sign/execute publish-tx externally.
# That schedules the round. After the vault's round notice (two hours by
# default), rerun publish-tx: it now builds the permissionless publication.
# Read the confirmed RoundPublished event to obtain the shared Round ID.
npm run holder-rewards -- advance --config config.json --dir operator-data --round 0xROUND
npm run holder-rewards -- relay --config config.json --dir operator-data --round 0xROUND --manifest operator-data/rounds/0/manifest.json
```

Collection is permissionless and venue specific
(`MigratorTransactions.collectCetusFees` or `collectBluefinFees`); the operator
does not collect. `prepare` allocates the vault's whole unreserved rewards
balance, in both assets, at the time it runs.

`index` replays from the coin's defining package creation, starts reward
weighting at the vault's creation (migration), and saves batches of up to 100
checkpoints plus a matching ledger watermark. Journal files are arrays named
`checkpoints/batch-FIRST_SEQUENCE.json`; each journal is durable before its
ledger snapshot. The final partial batch is flushed at `--until`. A failed fetch
or crash replays only the unfinished batch and never advances its durable
watermark early. Each resulting address balance applies until the next
checkpoint. Same-checkpoint transfers are netted. Amounts are atomic-unit
`bigint`, weight is atomic units × milliseconds, and proportional division
rounds down. Dust stays in the vault's rewards balance for later rounds.

`prepare` writes `rounds/N/accounting.json`, `manifest.json`, and
`pending.json`. It allocates both assets according to eligible holding time and
freezes indexing until publication is confirmed. The manifest's version
follows the vault package's live version, read on every command: version 2 on
vault version 1, version 3 from vault version 2. `inspect` reports both as
`packageVersion` and `manifestVersion`. `publish-tx` rejects a manifest of the
other version, and for version 3 builds `schedule_proven_round` with the last
leaf and its proof. No weight or no payable amount
means no round. Exclusions include the zero address, the vault, and additional
configured custody addresses. Set a public, stable eligibility policy before
publishing. Accounting excludes balances inside contracts and does not infer the
beneficial owners of exchange or LP custody. Rounds are limited to 65,536
payable addresses; exceeding this limit stops preparation rather than silently
dropping holders.

`advance` checks the confirmed round against the full manifest, resets holding
weights at the same checkpoint, and allows the next interval. Old manifests and
rounds remain usable. `relay` reads the on-chain bitmap and emits unsigned
batches of up to ten unpaid claims. Anyone can run it using a public manifest
and round ID. To execute payouts with a gas-only key, provide
`HOLDER_REWARDS_RELAYER_KEY` through your secret manager and add `--execute`.
This supports an Ed25519 `suiprivkey`; the relay key needs no admin
capability. Rerunning refreshes paid bits. A racing claim can abort a batch,
after which rerunning skips the already paid allocations.

## Vault upgrade to version 2

No setting selects the manifest format. Every command reads the vault's
`PackageVersion`, so the switch to Merkle-sum rounds happens when the upgrade
is activated on chain. On that day:

1. Run `inspect` until `packageVersion` is `2` and `manifestVersion` is `3`.
   It only reads, so the config needs no change yet. Publishing the upgraded
   package does not advance the version: until it does, only the version 1
   bytecode passes the version check, so leave `vault.packageId` alone.
2. Once the version is `2`, set `vault.packageId` in the config to the
   upgraded package ID. Calls target it; `originalPackageId` and the shared
   objects do not change. Since the version advanced, the version 1 bytecode
   aborts every call, claims included.
3. If a round was prepared but not published before the upgrade, run `prepare`
   again. It replaces the pending version 2 manifest with a version 3 one for
   the same interval, and keeps the replaced manifest and accounting under
   `rounds/N/superseded-v2/`. Publish the new manifest in place of the old
   one, then run `publish-tx`: it schedules the round again with
   `schedule_proven_round`, also when version 1 had already scheduled it,
   because that schedule can no longer be published (`unproven_round`).
4. Rounds version 1 published need nothing. `advance` and `relay` keep using
   their version 2 manifests and 32-byte proofs until each round closes.

Before the upgrade the operator keeps building version 2 manifests. Vault
version 1 checks no proof when it schedules, so it would accept a manifest
version 3 root and publish a round that pays no claim until it closes: never
pass one to `scheduleRound`. `publish-tx` refuses to. Vault version 2 rejects
a manifest version 2 (plain) root.

## Recovery and trust

Use one writer per data directory. Files are fsynced and atomically renamed with
the checkpoint watermark in the same ledger. After a process crash, first verify
no operator is running, then remove the stale `operator-data/.lock` directory.
The file store's lock is a local directory, so it does not protect a vault
written from more than one host. A service supplies its own
`HolderRewardsStore`: each `write` must be atomic and durable before it
resolves, and `withLock` must exclude every other writer across processes and
hosts (for example, a Postgres transaction-scoped advisory lock keyed by vault,
which also releases when its connection dies).
Re-running indexing or advance is safe. If rebuilding from scratch after prior
publications, replay to each published round's end and call `advance` with that
round and its original manifest in order; then resume indexing. Never invent a
new holder snapshot to skip missing history.

Publish each round's manifest, accounting policy, exclusions, and checkpoint
journal through durable public storage before signing. The contract stores the
manifest digest, not its bytes or URL. Availability is necessary for
independent claims.

Publication is trusted allocation: a Blast administrator can allocate rewards
to itself or omit holders. On-chain checks prevent reserving more than the
vault's unreserved rewards. From vault version 2 they also prove that the
root's leaves add up to exactly the round's budget, so every leaf can be paid;
on version 1 the root's totals are unproven. No version proves historical
eligibility. A scheduled round can be cancelled before
publication; a published round returns its unclaimed balances and unsettled gas
reserve to the vault at its claim deadline (`close_round`, permissionless).
Claims never pause and stay payable while the vault package version is
current; a vault upgrade advances the version and the migrators relink in the
same window.
