import { bcs } from "@mysten/sui/bcs";
import {
  fromHex,
  isValidSuiAddress,
  normalizeSuiAddress,
  toHex,
} from "@mysten/sui/utils";
import { blake2b } from "@noble/hashes/blake2.js";
import { requireU64 } from "../integers.ts";
import {
  blake2b256,
  merkleLayers,
  merkleLeaf,
  merkleNode,
  merkleProof,
  merkleRoot,
} from "../merkle.ts";
import type { RewardTreeNode } from "./tree.ts";
import {
  openRewardTree,
  parseRewardTreeEntry,
  REWARD_TREE_ENTRY_LENGTH,
  rewardTreeEntry,
  rewardTreeLayers,
  rewardTreeParent,
  rewardTreeProof,
  rewardTreeRoot,
} from "./tree.ts";

export const MAX_REWARD_LEAVES = 65_536;
export type HolderWeight = { address: string; weight: bigint };
export type RewardAllocation = {
  beneficiary: string;
  memeAmount: bigint;
  quoteAmount: bigint;
};
/**
 * The tree a round's root commits, by the vault package version that
 * publishes it. 2 is version 1's plain Merkle tree, whose root commits no
 * totals. 3 is the Merkle-sum tree (`blast_vault::reward_tree`) of version 2
 * and later: `holder_rewards::schedule_proven_round` accepts its root only
 * when it allocates exactly the round's leaf count, Meme and Quote.
 */
export type RewardManifestVersion = 2 | 3;
export type RewardProof = {
  index: string;
  beneficiary: string;
  memeAmount: string;
  quoteAmount: string;
  /**
   * Bottom up, as hex: the 32-byte siblings of a version 2 manifest, or the
   * 48-byte `reward_tree` entries (digest, then Meme and Quote as
   * little-endian u64) of a version 3 manifest.
   */
  proof: string[];
};
export type RewardManifest = {
  version: RewardManifestVersion;
  vaultId: string;
  number: string;
  startCheckpoint: string;
  endCheckpoint: string;
  root: string;
  manifestDigest: string;
  memeAmount: string;
  quoteAmount: string;
  allocations: RewardProof[];
};

/** Complete commitment after durable paged construction; it does not contain all proofs in memory. */
export type RewardManifestSummary = Omit<RewardManifest, "allocations"> & {
  leafCount: number;
};

/**
 * One immutable, canonically ordered allocation snapshot and its durable output namespace.
 * Writes must reject different content at an existing position and resolve only after durability.
 * The caller owns snapshot identity, progress, locking, and publication readiness.
 * A stored hash is one tree node as hex: a 32-byte digest in a version 2 manifest, a 48-byte
 * `reward_tree` entry in a version 3 manifest, so one namespace holds one version.
 */
export type RewardManifestPageStore = {
  readAllocations(
    offset: number,
    count: number,
  ): Promise<readonly RewardAllocation[]>;
  readHashes(
    level: number,
    offset: number,
    count: number,
  ): Promise<readonly string[]>;
  writeHashes(
    level: number,
    offset: number,
    hashes: readonly string[],
  ): Promise<void>;
  readProofs(offset: number, count: number): Promise<readonly RewardProof[]>;
  writeProofs(offset: number, proofs: readonly RewardProof[]): Promise<void>;
};

const leafBcs = bcs.struct("RewardLeaf", {
  vault: bcs.Address,
  number: bcs.u64(),
  index: bcs.u64(),
  beneficiary: bcs.Address,
  meme: bcs.u64(),
  quote: bcs.u64(),
});
const manifestBcs = bcs.struct("RewardManifest", {
  vault: bcs.Address,
  number: bcs.u64(),
  start: bcs.u64(),
  end: bcs.u64(),
  leaves: bcs.vector(leafBcs),
});
const manifestHeaderBcs = bcs.struct("RewardManifestHeader", {
  vault: bcs.Address,
  number: bcs.u64(),
  start: bcs.u64(),
  end: bcs.u64(),
});
/**
 * `blast_vault::constants::reward_leaf_domain`: the leaves of the rounds vault
 * version 1 publishes hash as `merkle::leaf(REWARD_LEAF_DOMAIN, bcs(leaf))`.
 */
export const REWARD_LEAF_DOMAIN = "blast-holder-rewards-v2";
/**
 * `blast_vault::constants::proven_reward_leaf_domain`: the leaf domain of
 * every round scheduled with `schedule_proven_round`, in its Merkle-sum tree.
 */
export const PROVEN_REWARD_LEAF_DOMAIN = "blast-holder-rewards-v3";

/** The hex of the entry beside a node that has no right neighbour: 48 zero bytes. */
const EMPTY_ENTRY_HEX = "00".repeat(REWARD_TREE_ENTRY_LENGTH);

const LEAF_DOMAINS = {
  2: REWARD_LEAF_DOMAIN,
  3: PROVEN_REWARD_LEAF_DOMAIN,
} as const;

/**
 * The manifest version the vault package's live version schedules
 * (`PackageVersion<BLAST_VAULT_PACKAGE>.version`): version 1's
 * `schedule_round` takes a plain root; from version 2 `schedule_round` always
 * aborts and `schedule_proven_round` takes a sum-tree root.
 */
export function rewardManifestVersion(
  vaultPackageVersion: bigint,
): RewardManifestVersion {
  if (typeof vaultPackageVersion !== "bigint")
    throw new TypeError("a vault package version is a bigint");
  if (vaultPackageVersion < 1n)
    throw new RangeError("a vault package version starts at 1");
  return vaultPackageVersion === 1n ? 2 : 3;
}

function requireManifestVersion(version: unknown): RewardManifestVersion {
  if (version !== 2 && version !== 3)
    throw new Error("unsupported manifest version");
  return version;
}

/** One leaf digest: `blake2b256(0x00 || the version's leaf domain || bcs(leaf))`. */
function rewardLeaf(
  version: RewardManifestVersion,
  bytes: Uint8Array,
): Uint8Array {
  return merkleLeaf(LEAF_DOMAINS[version], bytes);
}

/** A manifest's root and each leaf's proof, in the tree its version commits. */
function rewardTree(
  version: RewardManifestVersion,
  leaves: readonly RewardTreeNode[],
): { root: Uint8Array; proof(index: number): Uint8Array[] } {
  if (version === 2) {
    const layers = merkleLayers(leaves.map((leaf) => leaf.digest));
    return {
      root: merkleRoot(layers),
      proof: (index) => merkleProof(layers, index),
    };
  }
  const layers = rewardTreeLayers(leaves);
  return {
    root: rewardTreeRoot(layers).digest,
    proof: (index) => rewardTreeProof(layers, index),
  };
}

/** Exact atomic-unit allocations, rounded down. Dust stays in the vault rewards balance. */
export function allocateHolderRewards(
  holders: readonly HolderWeight[],
  memeBudget: bigint,
  quoteBudget: bigint,
) {
  requireU64("memeBudget", memeBudget);
  requireU64("quoteBudget", quoteBudget);
  const weights = new Map<string, bigint>();
  for (const holder of holders) {
    if (holder.weight < 0n) throw new RangeError("weight must be nonnegative");
    const address = rewardAddress(holder.address);
    weights.set(address, (weights.get(address) ?? 0n) + holder.weight);
  }
  const total = [...weights.values()].reduce((sum, weight) => sum + weight, 0n);
  const allocations: RewardAllocation[] = [];
  let memeDust = memeBudget;
  let quoteDust = quoteBudget;
  if (total > 0n) {
    for (const [beneficiary, weight] of [...weights.entries()].sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
    )) {
      const memeAmount = (memeBudget * weight) / total;
      const quoteAmount = (quoteBudget * weight) / total;
      if (memeAmount === 0n && quoteAmount === 0n) continue;
      allocations.push({ beneficiary, memeAmount, quoteAmount });
      memeDust -= memeAmount;
      quoteDust -= quoteAmount;
    }
  }
  return { allocations, memeDust, quoteDust };
}

/**
 * Atoms of each asset = floor(budget * wallet weight / frozen global weight), never a page
 * denominator. Remainders stay holder-owned; sum memeAllocated and quoteAllocated over every page
 * to calculate global dust. Inputs are distinct qualifying wallets in canonical order; carry
 * lastAddress into the next page.
 */
export function allocateHolderRewardPage(
  holders: readonly HolderWeight[],
  memeBudget: bigint,
  quoteBudget: bigint,
  totalWeight: bigint,
  afterAddress?: string,
) {
  requireU64("memeBudget", memeBudget);
  requireU64("quoteBudget", quoteBudget);
  if (totalWeight <= 0n) throw new RangeError("global weight must be positive");
  let lastAddress =
    afterAddress === undefined ? undefined : rewardAddress(afterAddress);
  let pageWeight = 0n;
  let memeAllocated = 0n;
  let quoteAllocated = 0n;
  const allocations: RewardAllocation[] = [];
  for (const holder of holders) {
    const beneficiary = rewardAddress(holder.address);
    if (lastAddress !== undefined && beneficiary <= lastAddress)
      throw new RangeError(
        "holder pages must be distinct and canonically ordered",
      );
    if (holder.weight < 0n) throw new RangeError("weight must be nonnegative");
    pageWeight += holder.weight;
    if (pageWeight > totalWeight)
      throw new RangeError("page weight exceeds global weight");
    const memeAmount = (memeBudget * holder.weight) / totalWeight;
    const quoteAmount = (quoteBudget * holder.weight) / totalWeight;
    if (memeAmount > 0n || quoteAmount > 0n)
      allocations.push({ beneficiary, memeAmount, quoteAmount });
    memeAllocated += memeAmount;
    quoteAllocated += quoteAmount;
    lastAddress = beneficiary;
  }
  return {
    allocations,
    pageWeight,
    memeAllocated,
    quoteAllocated,
    lastAddress,
  };
}

/**
 * Builds the public payout list and every positional proof, independent of the signing key.
 * `version` is the tree the vault's live package version schedules (`rewardManifestVersion`);
 * build no other. Vault version 2 rejects a plain root; vault version 1 checks no proof, so
 * a sum-tree root scheduled there would publish a round that pays no claim until it closes.
 */
export function buildRewardManifest(options: {
  version: RewardManifestVersion;
  vaultId: string;
  number: bigint;
  startCheckpoint: bigint;
  endCheckpoint: bigint;
  allocations: readonly RewardAllocation[];
}): RewardManifest {
  const version = requireManifestVersion(options.version);
  const vaultId = rewardAddress(options.vaultId);
  requireU64("number", options.number);
  requireU64("startCheckpoint", options.startCheckpoint);
  requireU64("endCheckpoint", options.endCheckpoint);
  if (options.startCheckpoint >= options.endCheckpoint)
    throw new RangeError("checkpoint interval must be nonempty");
  if (
    options.allocations.length === 0 ||
    options.allocations.length > MAX_REWARD_LEAVES
  )
    throw new RangeError("invalid allocation count");
  const seen = new Set<string>();
  const allocations = options.allocations
    .map((allocation) => {
      const beneficiary = rewardAddress(allocation.beneficiary);
      if (seen.has(beneficiary)) throw new Error("duplicate beneficiary");
      seen.add(beneficiary);
      requireU64("memeAmount", allocation.memeAmount);
      requireU64("quoteAmount", allocation.quoteAmount);
      if (allocation.memeAmount === 0n && allocation.quoteAmount === 0n)
        throw new RangeError("allocation must be nonzero");
      return { ...allocation, beneficiary };
    })
    .sort((a, b) =>
      a.beneficiary < b.beneficiary
        ? -1
        : a.beneficiary > b.beneficiary
          ? 1
          : 0,
    );
  const leaves = allocations.map((allocation, index) => ({
    vault: vaultId,
    number: options.number,
    index: BigInt(index),
    beneficiary: allocation.beneficiary,
    meme: allocation.memeAmount,
    quote: allocation.quoteAmount,
  }));
  const tree = rewardTree(
    version,
    leaves.map((leaf) => ({
      digest: rewardLeaf(version, leafBcs.serialize(leaf).toBytes()),
      memeAmount: leaf.meme,
      quoteAmount: leaf.quote,
    })),
  );
  const memeAmount = requireU64(
    "total Meme",
    allocations.reduce((sum, item) => sum + item.memeAmount, 0n),
  );
  const quoteAmount = requireU64(
    "total Quote",
    allocations.reduce((sum, item) => sum + item.quoteAmount, 0n),
  );
  return {
    version,
    vaultId,
    number: options.number.toString(),
    startCheckpoint: options.startCheckpoint.toString(),
    endCheckpoint: options.endCheckpoint.toString(),
    root: toHex(tree.root),
    manifestDigest: toHex(
      blake2b256(
        manifestBcs
          .serialize(
            {
              vault: vaultId,
              number: options.number,
              start: options.startCheckpoint,
              end: options.endCheckpoint,
              leaves,
            },
            { maxSize: 16_000_000 },
          )
          .toBytes(),
      ),
    ),
    memeAmount: memeAmount.toString(),
    quoteAmount: quoteAmount.toString(),
    allocations: allocations.map((allocation, index) => ({
      index: index.toString(),
      beneficiary: allocation.beneficiary,
      memeAmount: allocation.memeAmount.toString(),
      quoteAmount: allocation.quoteAmount.toString(),
      proof: tree.proof(index).map(toHex),
    })),
  };
}

/**
 * Constructs the same BCS commitment/tree as buildRewardManifest using bounded
 * hash pages and pageSize proofs at once. Each durable output page is
 * read back before proceeding. Restarts replay identical writes; no partial result is returned.
 */
export async function buildRewardManifestPages(
  options: Omit<Parameters<typeof buildRewardManifest>[0], "allocations"> & {
    leafCount: number;
    pageSize: number;
  },
  store: RewardManifestPageStore,
): Promise<RewardManifestSummary> {
  const version = requireManifestVersion(options.version);
  const vaultId = rewardAddress(options.vaultId);
  requireU64("number", options.number);
  requireU64("startCheckpoint", options.startCheckpoint);
  requireU64("endCheckpoint", options.endCheckpoint);
  if (options.startCheckpoint >= options.endCheckpoint)
    throw new RangeError("checkpoint interval must be nonempty");
  if (
    !Number.isSafeInteger(options.leafCount) ||
    options.leafCount < 1 ||
    options.leafCount > MAX_REWARD_LEAVES
  )
    throw new RangeError("invalid allocation count");
  if (
    !Number.isSafeInteger(options.pageSize) ||
    options.pageSize < 1 ||
    options.pageSize > MAX_REWARD_LEAVES
  )
    throw new RangeError("invalid page size");
  const digest = blake2b.create({ dkLen: 32 });
  digest.update(
    manifestHeaderBcs
      .serialize({
        vault: vaultId,
        number: options.number,
        start: options.startCheckpoint,
        end: options.endCheckpoint,
      })
      .toBytes(),
  );
  digest.update(bcs.uleb128().serialize(options.leafCount).toBytes());
  const readHashes = async (level: number, offset: number, count: number) => {
    const hashes = await store.readHashes(level, offset, count);
    if (hashes.length !== count) throw new Error("incomplete Merkle page");
    for (const hash of hashes) rewardNode(version, hash);
    return hashes;
  };
  const writeHashes = async (
    level: number,
    offset: number,
    hashes: readonly string[],
  ) => {
    await store.writeHashes(level, offset, hashes);
    const stored = await readHashes(level, offset, hashes.length);
    if (stored.some((hash, i) => hash !== hashes[i]))
      throw new Error("Merkle page readback mismatch");
  };
  const { memeAmount, quoteAmount } = await writeManifestLeaves(
    options,
    vaultId,
    digest,
    store,
    writeHashes,
  );
  const level = await buildManifestMerkleLayers(
    options,
    readHashes,
    writeHashes,
  );
  const top = (await readHashes(level, 0, 1))[0];
  if (top === undefined) throw new Error("missing Merkle root");
  const root = rewardNode(version, top);
  // A sum tree's top entry carries what `schedule_proven_round` will compare with the budget.
  if (
    version === 3 &&
    (root.memeAmount !== memeAmount || root.quoteAmount !== quoteAmount)
  )
    throw new Error("tree totals do not match the allocations");
  const summary: RewardManifestSummary = {
    version,
    vaultId,
    number: options.number.toString(),
    startCheckpoint: options.startCheckpoint.toString(),
    endCheckpoint: options.endCheckpoint.toString(),
    root: toHex(root.digest),
    manifestDigest: toHex(digest.digest()),
    memeAmount: memeAmount.toString(),
    quoteAmount: quoteAmount.toString(),
    leafCount: options.leafCount,
  };
  await writeManifestProofs(options, summary, store, readHashes);
  return summary;
}

type PagedManifestOptions = Omit<
  Parameters<typeof buildRewardManifest>[0],
  "allocations"
> & { leafCount: number; pageSize: number };
type ReadRewardHashes = (
  level: number,
  offset: number,
  count: number,
) => Promise<readonly string[]>;
type WriteRewardHashes = (
  level: number,
  offset: number,
  hashes: readonly string[],
) => Promise<void>;

function rewardLeafBytes(
  options: PagedManifestOptions,
  vaultId: string,
  allocation: RewardAllocation,
  index: number,
) {
  const beneficiary = rewardAddress(allocation.beneficiary);
  if (allocation.beneficiary !== beneficiary)
    throw new RangeError("manifest beneficiary must be canonical");
  requireU64("memeAmount", allocation.memeAmount);
  requireU64("quoteAmount", allocation.quoteAmount);
  if (allocation.memeAmount === 0n && allocation.quoteAmount === 0n)
    throw new RangeError("allocation must be nonzero");
  return leafBcs
    .serialize({
      vault: vaultId,
      number: options.number,
      index: BigInt(index),
      beneficiary,
      meme: allocation.memeAmount,
      quote: allocation.quoteAmount,
    })
    .toBytes();
}
async function writeManifestLeaves(
  options: PagedManifestOptions,
  vaultId: string,
  digest: ReturnType<typeof blake2b.create>,
  store: RewardManifestPageStore,
  writeHashes: WriteRewardHashes,
) {
  let memeAmount = 0n;
  let quoteAmount = 0n;
  let previous: string | undefined;
  for (let offset = 0; offset < options.leafCount; offset += options.pageSize) {
    const count = Math.min(options.pageSize, options.leafCount - offset);
    const allocations = await store.readAllocations(offset, count);
    if (allocations.length !== count)
      throw new Error("incomplete allocation page");
    const hashes: string[] = [];
    for (const [i, allocation] of allocations.entries()) {
      const bytes = rewardLeafBytes(options, vaultId, allocation, offset + i);
      if (previous !== undefined && allocation.beneficiary <= previous)
        throw new RangeError(
          "manifest pages must be distinct and canonically ordered",
        );
      previous = allocation.beneficiary;
      memeAmount = requireU64("total Meme", memeAmount + allocation.memeAmount);
      quoteAmount = requireU64(
        "total Quote",
        quoteAmount + allocation.quoteAmount,
      );
      digest.update(bytes);
      hashes.push(rewardLeafNode(options.version, bytes, allocation));
    }
    await writeHashes(0, offset, hashes);
  }
  return { memeAmount, quoteAmount };
}
async function buildManifestMerkleLayers(
  options: PagedManifestOptions,
  readHashes: ReadRewardHashes,
  writeHashes: WriteRewardHashes,
) {
  let width = options.leafCount;
  let level = 0;
  while (width > 1) {
    const parentWidth = Math.ceil(width / 2);
    for (let offset = 0; offset < parentWidth; offset += options.pageSize) {
      const count = Math.min(options.pageSize, parentWidth - offset);
      const below = await readHashes(
        level,
        offset * 2,
        Math.min(count * 2, width - offset * 2),
      );
      const parents: string[] = [];
      for (let i = 0; i < below.length; i += 2)
        parents.push(
          rewardParentNode(options.version, below[i] ?? "", below[i + 1]),
        );
      await writeHashes(level + 1, offset, parents);
    }
    width = parentWidth;
    level += 1;
  }
  return level;
}
async function writeManifestProofs(
  options: PagedManifestOptions,
  summary: RewardManifestSummary,
  store: RewardManifestPageStore,
  readHashes: ReadRewardHashes,
) {
  for (let offset = 0; offset < options.leafCount; offset += options.pageSize) {
    const count = Math.min(options.pageSize, options.leafCount - offset);
    const allocations = await store.readAllocations(offset, count);
    if (allocations.length !== count)
      throw new Error("incomplete allocation page");
    const hashes = await readHashes(0, offset, count);
    const proofs = allocations.map((allocation, i): RewardProof => {
      if (
        rewardLeafNode(
          options.version,
          rewardLeafBytes(options, summary.vaultId, allocation, offset + i),
          allocation,
        ) !== hashes[i]
      )
        throw new Error("allocation snapshot changed during construction");
      return {
        index: (offset + i).toString(),
        beneficiary: allocation.beneficiary,
        memeAmount: allocation.memeAmount.toString(),
        quoteAmount: allocation.quoteAmount.toString(),
        proof: [],
      };
    });
    await fillManifestProofs(options, offset, proofs, readHashes);
    for (const proof of proofs)
      if (!verifyRewardSummaryProof(summary, proof))
        throw new Error("proof does not match constructed root");
    await store.writeProofs(offset, proofs);
    const stored = await store.readProofs(offset, count);
    if (!rewardProofPagesMatch(stored, proofs))
      throw new Error("proof page readback mismatch");
  }
}
async function fillManifestProofs(
  options: PagedManifestOptions,
  offset: number,
  proofs: RewardProof[],
  readHashes: ReadRewardHashes,
) {
  let width = options.leafCount;
  for (let proofLevel = 0; width > 1; proofLevel += 1) {
    const first = Math.floor(offset / 2 ** proofLevel);
    const last = Math.floor((offset + proofs.length - 1) / 2 ** proofLevel);
    const start = first - (first % 2);
    const end = Math.min(width - 1, last + (last % 2 === 0 ? 1 : 0));
    const siblings = await readHashes(proofLevel, start, end - start + 1);
    for (const [i, proof] of proofs.entries()) {
      const position = Math.floor((offset + i) / 2 ** proofLevel);
      const sibling = position ^ 1;
      // An unpaired node pairs with itself in a plain tree, with the empty entry in a sum tree.
      const hash =
        sibling < width
          ? siblings[sibling - start]
          : options.version === 2
            ? siblings[position - start]
            : EMPTY_ENTRY_HEX;
      if (hash === undefined) throw new Error("missing proof sibling");
      proof.proof.push(hash);
    }
    width = Math.ceil(width / 2);
  }
}

/** A stored tree node as its digest and, in a sum tree, the amounts below it. */
function rewardNode(
  version: RewardManifestVersion,
  value: string,
): RewardTreeNode {
  return version === 2
    ? { digest: rewardDigest(value), memeAmount: 0n, quoteAmount: 0n }
    : parseRewardTreeEntry(rewardTreeEntryBytes(value));
}
/** One allocation's stored leaf node: its leaf digest, with its amounts in a sum tree. */
function rewardLeafNode(
  version: RewardManifestVersion,
  bytes: Uint8Array,
  allocation: RewardAllocation,
): string {
  const digest = rewardLeaf(version, bytes);
  return toHex(
    version === 2
      ? digest
      : rewardTreeEntry({
          digest,
          memeAmount: allocation.memeAmount,
          quoteAmount: allocation.quoteAmount,
        }),
  );
}
/** The stored node above `left` and its right neighbour, if it has one. */
function rewardParentNode(
  version: RewardManifestVersion,
  left: string,
  right: string | undefined,
): string {
  if (version === 2) {
    const digest = rewardDigest(left);
    return toHex(
      merkleNode(digest, right === undefined ? digest : rewardDigest(right)),
    );
  }
  return toHex(
    rewardTreeEntry(
      rewardTreeParent(
        rewardNode(version, left),
        right === undefined ? undefined : rewardNode(version, right),
      ),
    ),
  );
}
function rewardProofPagesMatch(
  stored: readonly RewardProof[],
  proofs: readonly RewardProof[],
) {
  return !(
    stored.length !== proofs.length ||
    stored.some((actual, i) => {
      const wanted = proofs[i];
      return (
        wanted === undefined ||
        actual.index !== wanted.index ||
        actual.beneficiary !== wanted.beneficiary ||
        actual.memeAmount !== wanted.memeAmount ||
        actual.quoteAmount !== wanted.quoteAmount ||
        actual.proof.length !== wanted.proof.length ||
        actual.proof.some((hash, n) => hash !== wanted.proof[n])
      );
    })
  );
}

/**
 * Whether `holder_rewards::claim` would accept `allocation` under the manifest's root: the
 * version's leaf domain and exact positional proof. A version 3 proof must also add up to the
 * manifest's Meme and Quote, as `schedule_proven_round` requires of the last leaf.
 */
export function verifyRewardProof(
  manifest: RewardManifest,
  allocation: RewardProof,
): boolean {
  return verifyRewardSummaryProof(
    { ...manifest, leafCount: manifest.allocations.length },
    allocation,
  );
}

/** Checks one durable proof without loading every allocation; no historical or financial policy is inferred. */
export function verifyRewardSummaryProof(
  manifest: RewardManifestSummary,
  allocation: RewardProof,
): boolean {
  try {
    const version = requireManifestVersion(manifest.version);
    let index = Number(requireU64("index", BigInt(allocation.index)));
    const count = manifest.leafCount;
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > MAX_REWARD_LEAVES ||
      index >= count
    )
      return false;
    const memeAmount = requireU64("meme", BigInt(allocation.memeAmount));
    const quoteAmount = requireU64("quote", BigInt(allocation.quoteAmount));
    let digest = rewardLeaf(
      version,
      leafBcs
        .serialize({
          vault: rewardAddress(manifest.vaultId),
          number: requireU64("number", BigInt(manifest.number)),
          index: BigInt(index),
          beneficiary: rewardAddress(allocation.beneficiary),
          meme: memeAmount,
          quote: quoteAmount,
        })
        .toBytes(),
    );
    if (version === 3) {
      const totals = openRewardTree(
        rewardDigest(manifest.root),
        { digest, memeAmount, quoteAmount },
        index,
        count,
        allocation.proof.map(rewardTreeEntryBytes),
      );
      return (
        totals !== null &&
        totals.memeAmount === BigInt(manifest.memeAmount) &&
        totals.quoteAmount === BigInt(manifest.quoteAmount)
      );
    }
    if (allocation.proof.length !== Math.ceil(Math.log2(count))) return false;
    for (const sibling of allocation.proof) {
      const bytes = rewardDigest(sibling);
      digest =
        index % 2 === 0 ? merkleNode(digest, bytes) : merkleNode(bytes, digest);
      index = Math.floor(index / 2);
    }
    return toHex(digest) === toHex(rewardDigest(manifest.root));
  } catch {
    return false;
  }
}

/** Structural validation only; ready-plan evidence must prove durable construction upstream. */
export function validateRewardManifestSummary(
  summary: RewardManifestSummary,
): RewardManifestSummary {
  requireManifestVersion(summary.version);
  if (summary.vaultId !== rewardAddress(summary.vaultId))
    throw new TypeError("noncanonical vault");
  for (const key of [
    "number",
    "startCheckpoint",
    "endCheckpoint",
    "memeAmount",
    "quoteAmount",
  ] as const) {
    const value = requireU64(key, BigInt(summary[key]));
    if (value.toString() !== summary[key])
      throw new TypeError(`noncanonical ${key}`);
  }
  if (BigInt(summary.startCheckpoint) >= BigInt(summary.endCheckpoint))
    throw new RangeError("checkpoint interval must be nonempty");
  if (
    !Number.isSafeInteger(summary.leafCount) ||
    summary.leafCount < 1 ||
    summary.leafCount > MAX_REWARD_LEAVES
  )
    throw new RangeError("invalid allocation count");
  if (BigInt(summary.memeAmount) === 0n && BigInt(summary.quoteAmount) === 0n)
    throw new RangeError("empty budget");
  rewardDigest(summary.root);
  rewardDigest(summary.manifestDigest);
  return summary;
}

/** Rejects edited totals, roots, ordering, proofs and manifests before creating transactions. */
export function validateRewardManifest(
  manifest: RewardManifest,
): RewardManifest {
  const expected = buildRewardManifest({
    version: requireManifestVersion(manifest.version),
    vaultId: manifest.vaultId,
    number: BigInt(manifest.number),
    startCheckpoint: BigInt(manifest.startCheckpoint),
    endCheckpoint: BigInt(manifest.endCheckpoint),
    allocations: manifest.allocations.map((allocation) => ({
      beneficiary: allocation.beneficiary,
      memeAmount: BigInt(allocation.memeAmount),
      quoteAmount: BigInt(allocation.quoteAmount),
    })),
  });
  for (const key of [
    "vaultId",
    "number",
    "startCheckpoint",
    "endCheckpoint",
    "root",
    "manifestDigest",
    "memeAmount",
    "quoteAmount",
  ] as const) {
    if (manifest[key] !== expected[key])
      throw new Error(`manifest ${key} mismatch`);
  }
  for (const [i, wanted] of expected.allocations.entries()) {
    const actual = manifest.allocations[i];
    if (
      !actual ||
      actual.index !== wanted.index ||
      actual.beneficiary !== wanted.beneficiary ||
      actual.memeAmount !== wanted.memeAmount ||
      actual.quoteAmount !== wanted.quoteAmount ||
      actual.proof.length !== wanted.proof.length ||
      actual.proof.some((proof, n) => proof !== wanted.proof[n])
    )
      throw new Error("manifest allocation mismatch");
  }
  return expected;
}

export function rewardAddress(value: string): string {
  const address = normalizeSuiAddress(value);
  if (!isValidSuiAddress(address) || BigInt(address) === 0n)
    throw new TypeError("invalid nonzero Sui address");
  return address;
}

export function rewardDigest(value: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(value))
    throw new TypeError("digest must be 32 canonical hex bytes");
  return fromHex(value);
}

/** One version 3 proof entry or stored tree node: 48 canonical hex bytes. */
export function rewardTreeEntryBytes(value: string): Uint8Array {
  if (!/^[0-9a-f]{96}$/.test(value))
    throw new TypeError("tree entry must be 48 canonical hex bytes");
  return fromHex(value);
}
