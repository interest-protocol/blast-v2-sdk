import { requireU64, U64_MAX } from "../integers.ts";
import { merkleNode } from "../merkle.ts";

/**
 * `blast_vault::reward_tree`'s entry length: a 32-byte digest, then the Meme
 * and the Quote allocated below it, each a little-endian u64.
 */
export const REWARD_TREE_ENTRY_LENGTH = 48;

/** One node of the Merkle-sum tree: its digest and the atomic amounts allocated below it. */
export type RewardTreeNode = {
  digest: Uint8Array;
  memeAmount: bigint;
  quoteAmount: bigint;
};

/** What a verified path adds up to: everything the root allocates, in atomic units. */
export type RewardTreeTotals = { memeAmount: bigint; quoteAmount: bigint };

/** The right neighbour of a node that has none: 48 zero bytes, which no real entry equals. */
const EMPTY_ENTRY = new Uint8Array(REWARD_TREE_ENTRY_LENGTH);

/** Mirrors `reward_tree::entry`: `digest || u64le(memeAmount) || u64le(quoteAmount)`. */
export function rewardTreeEntry(node: RewardTreeNode): Uint8Array {
  if (node.digest.length !== 32)
    throw new RangeError("a reward tree digest is 32 bytes");
  const bytes = new Uint8Array(REWARD_TREE_ENTRY_LENGTH);
  bytes.set(node.digest);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(32, requireU64("memeAmount", node.memeAmount), true);
  view.setBigUint64(40, requireU64("quoteAmount", node.quoteAmount), true);
  return bytes;
}

/** Splits a 48-byte entry into its digest and amounts. */
export function parseRewardTreeEntry(bytes: Uint8Array): RewardTreeNode {
  if (bytes.length !== REWARD_TREE_ENTRY_LENGTH)
    throw new RangeError("a reward tree entry is 48 bytes");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    digest: bytes.slice(0, 32),
    memeAmount: view.getBigUint64(32, true),
    quoteAmount: view.getBigUint64(40, true),
  };
}

/**
 * Every layer of the Merkle-sum tree `reward_tree::open` verifies, leaves
 * first and the one-node root layer last. A parent's digest is
 * `merkle::node(left entry, right entry)` and its amounts are its children's
 * sums; a node without a right neighbour pairs with the empty entry. Throws
 * when a sum passes u64, which the contract cannot open either.
 */
export function rewardTreeLayers(
  leaves: readonly RewardTreeNode[],
): RewardTreeNode[][] {
  if (leaves.length === 0) throw new RangeError("a reward tree needs a leaf");
  let layer = [...leaves];
  const layers = [layer];
  while (layer.length > 1) {
    const below = layer;
    layer = below.flatMap((left, i) =>
      i % 2 === 0 ? [rewardTreeParent(left, below[i + 1])] : [],
    );
    layers.push(layer);
  }
  return layers;
}

/** The node above `left` and its right neighbour, if it has one. */
export function rewardTreeParent(
  left: RewardTreeNode,
  right?: RewardTreeNode,
): RewardTreeNode {
  return {
    digest: merkleNode(
      rewardTreeEntry(left),
      right ? rewardTreeEntry(right) : EMPTY_ENTRY,
    ),
    memeAmount: requireU64(
      "total Meme",
      left.memeAmount + (right?.memeAmount ?? 0n),
    ),
    quoteAmount: requireU64(
      "total Quote",
      left.quoteAmount + (right?.quoteAmount ?? 0n),
    ),
  };
}

/** The root `schedule_proven_round` commits: the top node's 32-byte digest. */
export function rewardTreeRoot(
  layers: readonly RewardTreeNode[][],
): RewardTreeNode {
  const root = layers.at(-1)?.[0];
  if (!root) throw new RangeError("a reward tree needs a leaf");
  return root;
}

/** Leaf `index`'s proof, bottom up: the 48-byte entry beside each node on its path. */
export function rewardTreeProof(
  layers: readonly RewardTreeNode[][],
  index: number,
): Uint8Array[] {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= (layers[0]?.length ?? 0)
  )
    throw new RangeError(`no reward tree leaf at index ${index}`);
  return layers.slice(0, -1).map((layer, level) => {
    const sibling = layer[(index >> level) ^ 1];
    return sibling
      ? rewardTreeEntry(sibling)
      : new Uint8Array(REWARD_TREE_ENTRY_LENGTH);
  });
}

/**
 * Mirrors `reward_tree::open`: opens `leaf` at `index` among `leafCount`
 * leaves under `root` and returns what the whole tree allocates. Returns null
 * for a wrong depth, a malformed leaf or entry, a pairing that does not match
 * `leafCount`, a sum past u64, or a path that does not reach `root`.
 */
export function openRewardTree(
  root: Uint8Array,
  leaf: RewardTreeNode,
  index: number,
  leafCount: number,
  proof: readonly Uint8Array[],
): RewardTreeTotals | null {
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(leafCount) ||
    index < 0 ||
    index >= leafCount ||
    !isNode(leaf)
  )
    return null;
  let node: RewardTreeNode | null = leaf;
  let position = index;
  let width = leafCount;
  let level = 0;
  while (width > 1) {
    node = openedParent(node, proof[level], position, width);
    if (!node) return null;
    position = Math.floor(position / 2);
    width = Math.ceil(width / 2);
    level += 1;
  }

  const { digest, memeAmount, quoteAmount } = node;
  if (
    level !== proof.length ||
    digest.length !== root.length ||
    digest.some((byte, i) => byte !== root[i])
  )
    return null;

  return { memeAmount, quoteAmount };
}

/** A 32-byte digest with both amounts in u64: what Move's types already guarantee. */
function isNode(node: RewardTreeNode): boolean {
  const isU64 = (amount: bigint) =>
    typeof amount === "bigint" && amount >= 0n && amount <= U64_MAX;
  return (
    node.digest.length === 32 &&
    isU64(node.memeAmount) &&
    isU64(node.quoteAmount)
  );
}

/**
 * One level of `reward_tree::open`: the node above `node`, which sits at
 * `position` in a layer of `width` nodes, given the proof entry beside it.
 * Null when the entry is missing or malformed, is the empty entry anywhere
 * but beside the layer's unpaired last node, or pushes a sum past u64.
 */
function openedParent(
  node: RewardTreeNode,
  sibling: Uint8Array | undefined,
  position: number,
  width: number,
): RewardTreeNode | null {
  if (sibling?.length !== REWARD_TREE_ENTRY_LENGTH) return null;

  const isLeft = position % 2 === 0;
  const isUnpaired = isLeft && position + 1 === width;
  if (sibling.every((byte) => byte === 0) !== isUnpaired) return null;

  const amounts = parseRewardTreeEntry(sibling);
  const memeAmount = node.memeAmount + amounts.memeAmount;
  const quoteAmount = node.quoteAmount + amounts.quoteAmount;
  if (memeAmount > U64_MAX || quoteAmount > U64_MAX) return null;

  const own = rewardTreeEntry(node);
  return {
    digest: isLeft ? merkleNode(own, sibling) : merkleNode(sibling, own),
    memeAmount,
    quoteAmount,
  };
}
