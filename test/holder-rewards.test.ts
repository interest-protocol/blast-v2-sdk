import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { merkleLeaf } from "@interest-protocol/blast-core/merkle";
import type { RewardManifestVersion } from "@interest-protocol/blast-core/rewards/allocations";
import {
  allocateHolderRewards,
  buildRewardManifest,
  PROVEN_REWARD_LEAF_DOMAIN,
  REWARD_LEAF_DOMAIN,
  rewardManifestVersion,
  validateRewardManifest,
  verifyRewardProof,
} from "@interest-protocol/blast-core/rewards/allocations";
import {
  applyHolderCheckpoint,
  createHolderLedger,
  holderWeights,
  resetHolderWeights,
} from "@interest-protocol/blast-core/rewards/holders";
import {
  openRewardTree,
  parseRewardTreeEntry,
  rewardTreeEntry,
  rewardTreeLayers,
  rewardTreeProof,
  rewardTreeRoot,
} from "@interest-protocol/blast-core/rewards/tree";
import { bcs } from "@mysten/sui/bcs";
import { fromHex, normalizeSuiAddress, toHex } from "@mysten/sui/utils";

const ALICE = normalizeSuiAddress("0xa");
const BOB = normalizeSuiAddress("0xb");
const MEME = "0x42::meme::MEME";
const checkpoint = (
  sequence: bigint,
  timestampMs: bigint,
  changes: { address: string; amount: bigint }[],
) => ({
  sequence,
  digest: `checkpoint-${sequence}`,
  previousDigest: sequence === 0n ? null : `checkpoint-${sequence - 1n}`,
  timestampMs,
  changes,
});

/** The contracts' vectors, copied byte for byte from `docs/vectors/` at contracts `358fc949`. */
const VECTORS: [
  file: string,
  version: RewardManifestVersion,
  domain: string,
][] = [
  ["holder-rewards.json", 3, PROVEN_REWARD_LEAF_DOMAIN],
  ["holder-rewards-v2.json", 2, REWARD_LEAF_DOMAIN],
];
const readVector = (file: string) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"),
  );

for (const [file, version, domain] of VECTORS) {
  test(`contracts' v${version} vector (${file}) is reproduced byte for byte`, () => {
    const vector = readVector(file);
    assert.equal(vector.version, version);
    assert.equal(vector.leafDomain, domain);
    const actual = buildRewardManifest({
      version,
      vaultId: "0xd",
      number: 0n,
      startCheckpoint: 10n,
      endCheckpoint: 20n,
      allocations: [
        { beneficiary: "0xa", memeAmount: 10n, quoteAmount: 20n },
        { beneficiary: "0xb", memeAmount: 30n, quoteAmount: 40n },
        { beneficiary: "0xc", memeAmount: 50n, quoteAmount: 60n },
      ],
    });
    const { leafDomain: _, allocations, ...commitment } = vector;
    assert.deepEqual(actual, {
      ...commitment,
      allocations: allocations.map(
        ({ leaf: _leaf, ...allocation }: { leaf: string }) => allocation,
      ),
    });
    // Each leaf is `merkle::leaf(domain, bcs(vault, round, index, beneficiary, meme, quote))`.
    for (const allocation of allocations) {
      const payload = new Uint8Array([
        ...bcs.Address.serialize(vector.vaultId).toBytes(),
        ...bcs.u64().serialize(vector.number).toBytes(),
        ...bcs.u64().serialize(allocation.index).toBytes(),
        ...bcs.Address.serialize(allocation.beneficiary).toBytes(),
        ...bcs.u64().serialize(allocation.memeAmount).toBytes(),
        ...bcs.u64().serialize(allocation.quoteAmount).toBytes(),
      ]);
      assert.equal(toHex(merkleLeaf(domain, payload)), allocation.leaf);
      assert.equal(verifyRewardProof(actual, allocation), true);
    }
    assert.deepEqual(validateRewardManifest(vector), actual);
  });
}

test("the manifest version follows the vault package version", () => {
  assert.equal(rewardManifestVersion(1n), 2);
  assert.equal(rewardManifestVersion(2n), 3);
  assert.equal(rewardManifestVersion(3n), 3);
  assert.throws(() => rewardManifestVersion(0n), /starts at 1/);
  // A number or string must not fall through to version 3.
  for (const version of [1, "1"])
    assert.throws(
      () => rewardManifestVersion(version as unknown as bigint),
      /is a bigint/,
    );
  assert.throws(
    () =>
      buildRewardManifest({
        version: 1 as never,
        vaultId: "0xd",
        number: 0n,
        startCheckpoint: 0n,
        endCheckpoint: 1n,
        allocations: [{ beneficiary: ALICE, memeAmount: 1n, quoteAmount: 0n }],
      }),
    /unsupported manifest version/,
  );
});

test("the v3 vector's last leaf opens to the root's leaf count and totals, as schedule_proven_round checks", () => {
  const vector = readVector("holder-rewards.json");
  const root = fromHex(vector.root);
  const open = (
    index: number,
    leafCount: number,
    proof: string[] = vector.allocations[index].proof,
    amounts: { memeAmount?: bigint; quoteAmount?: bigint } = {},
  ) => {
    const allocation = vector.allocations[index];
    return openRewardTree(
      root,
      {
        digest: fromHex(allocation.leaf),
        memeAmount: BigInt(allocation.memeAmount),
        quoteAmount: BigInt(allocation.quoteAmount),
        ...amounts,
      },
      index,
      leafCount,
      proof.map((entry) => fromHex(entry)),
    );
  };
  for (const index of [0, 1, 2])
    assert.deepEqual(open(index, 3), { memeAmount: 90n, quoteAmount: 120n });
  // An unpaired last leaf pairs with 48 zero bytes, so another leaf count never opens.
  assert.equal(vector.allocations[2].proof[0], "00".repeat(48));
  assert.equal(open(2, 4), null);
  assert.equal(open(2, 2), null);
  assert.equal(open(1, 2), null);
  // A leaf that claims more than its entry carried no longer reaches the root.
  assert.equal(open(0, 3, undefined, { memeAmount: 11n }), null);
  const [sibling, uncle] = vector.allocations[0].proof as [string, string];
  // A sibling whose amounts were raised changes its parent's digest.
  const inflated = parseRewardTreeEntry(fromHex(sibling));
  assert.equal(
    open(0, 3, [
      toHex(rewardTreeEntry({ ...inflated, memeAmount: 31n })),
      uncle,
    ]),
    null,
  );
  // Wrong depth, a 32-byte sibling, and a real node replaced by the empty entry.
  assert.equal(open(0, 3, [sibling]), null);
  assert.equal(open(0, 3, [sibling, uncle, uncle]), null);
  assert.equal(open(0, 3, [sibling.slice(0, 64), uncle]), null);
  assert.equal(open(0, 3, ["00".repeat(48), uncle]), null);
  // A sum past u64 never opens.
  const max = (1n << 64n) - 1n;
  assert.equal(open(0, 3, undefined, { quoteAmount: max }), null);
});

test("a reward tree takes no malformed leaf or out-of-range index", () => {
  const leaf = {
    digest: new Uint8Array(32).fill(7),
    memeAmount: 1n,
    quoteAmount: 2n,
  };
  const other = {
    digest: new Uint8Array(32).fill(8),
    memeAmount: 3n,
    quoteAmount: 4n,
  };
  const single = rewardTreeLayers([leaf]);
  assert.deepEqual(rewardTreeProof(single, 0), []);
  for (const index of [1, -1, 0.5])
    assert.throws(() => rewardTreeProof(single, index), /no reward tree leaf/);

  const layers = rewardTreeLayers([leaf, other, leaf]);
  const root = rewardTreeRoot(layers).digest;
  const proof = rewardTreeProof(layers, 2);
  assert.deepEqual(openRewardTree(root, leaf, 2, 3, proof), {
    memeAmount: 5n,
    quoteAmount: 8n,
  });
  // Move's types rule these out; the port answers null instead of throwing.
  for (const malformed of [
    { ...leaf, digest: new Uint8Array(31) },
    { ...leaf, memeAmount: -1n },
    { ...leaf, quoteAmount: 1n << 64n },
  ])
    assert.equal(openRewardTree(root, malformed, 2, 3, proof), null);
  // The empty entry handed out is the caller's own copy.
  proof[0]?.fill(1);
  assert.deepEqual(rewardTreeProof(layers, 2)[0], new Uint8Array(48));
});

test("a v3 proof must add up to the manifest's totals and never verifies as v2", () => {
  const options = {
    vaultId: "0xd",
    number: 0n,
    startCheckpoint: 10n,
    endCheckpoint: 20n,
    allocations: [ALICE, BOB, normalizeSuiAddress("0xc")].map(
      (beneficiary, i) => ({
        beneficiary,
        memeAmount: BigInt(10 * (i + 1)),
        quoteAmount: BigInt(i),
      }),
    ),
  };
  const proven = buildRewardManifest({ ...options, version: 3 });
  const plain = buildRewardManifest({ ...options, version: 2 });
  assert.equal(proven.manifestDigest, plain.manifestDigest);
  assert.notEqual(proven.root, plain.root);
  for (const allocation of proven.allocations) {
    assert.ok(allocation.proof.every((entry) => entry.length === 96));
    assert.equal(verifyRewardProof(proven, allocation), true);
    assert.equal(
      verifyRewardProof({ ...proven, memeAmount: "61" }, allocation),
      false,
    );
    assert.equal(
      verifyRewardProof({ ...proven, version: 2 }, allocation),
      false,
    );
    assert.equal(verifyRewardProof(plain, allocation), false);
  }
  for (const allocation of plain.allocations) {
    assert.ok(allocation.proof.every((entry) => entry.length === 64));
    assert.equal(verifyRewardProof(proven, allocation), false);
  }
  assert.throws(
    () => validateRewardManifest({ ...proven, version: 2 }),
    /manifest root mismatch/,
  );
  // One leaf: the root is the leaf digest and the proof is empty.
  const single = buildRewardManifest({
    ...options,
    version: 3,
    allocations: options.allocations.slice(0, 1),
  });
  assert.deepEqual(single.allocations[0]?.proof, []);
  assert.equal(verifyRewardProof(single, single.allocations[0] as never), true);
});

test("Move opens the SDK's trees: roots the real reward_tree::open accepted for 1 to 8 leaves", () => {
  // Pinned by test/fixtures/reward-tree-358fc949.move, which opens every leaf of each tree.
  const roots: [count: number, root: string][] = [
    [1, "93a6b2eb643d54ee116fec1afb0ceb4b57e248a6c4d0a12258b40d085bb59e80"],
    [2, "d1ab7791b9d215d5c9317527628679be1593ff9d22927585158262dd5f33782e"],
    [5, "1214d9975b6c1dfc89af6795bc2fb3e5cac96ff3749e252d178119ed19c5d64e"],
    [7, "fe2d5f87620af4fec61e3368fefe5cb715df0d7e3840a1fc3c11f8b8d57c3081"],
    [8, "eb5ea50d7dc0303518c180c94916a4c3d89e0e91a6cf555600474b03206ac724"],
  ];
  const fixture = readFileSync(
    new URL("./fixtures/reward-tree-358fc949.move", import.meta.url),
    "utf8",
  );
  for (const [count, root] of roots) {
    const manifest = buildRewardManifest({
      version: 3,
      vaultId: "0xd",
      number: 7n,
      startCheckpoint: 10n,
      endCheckpoint: 20n,
      allocations: Array.from({ length: count }, (_, i) => ({
        beneficiary: `0x${(i + 1).toString(16)}`,
        memeAmount: BigInt(1000 + 7 * i),
        quoteAmount: BigInt(i),
      })),
    });
    assert.equal(manifest.root, root);
    for (const allocation of manifest.allocations) {
      assert.equal(verifyRewardProof(manifest, allocation), true);
      // The Move fixture opened exactly these proof entries.
      for (const entry of allocation.proof)
        assert.ok(fixture.includes(`x"${entry}"`), `${count}/${entry}`);
    }
  }
});

test("zero-address transfers are tracked but never become eligible recipients", () => {
  let ledger = createHolderLedger(MEME, 0n);
  ledger = applyHolderCheckpoint(
    ledger,
    checkpoint(0n, 1000n, [{ address: "0x0", amount: 100n }]),
  );
  ledger = applyHolderCheckpoint(ledger, checkpoint(1n, 2000n, []));
  assert.deepEqual(holderWeights(ledger), []);
});

test("allocation uses exact integers, aggregates wallets and leaves rounding dust", () => {
  const result = allocateHolderRewards(
    [
      { address: ALICE, weight: 1n },
      { address: BOB, weight: 2n },
      { address: ALICE, weight: 1n },
    ],
    11n,
    5n,
  );
  assert.deepEqual(result.allocations, [
    { beneficiary: ALICE, memeAmount: 5n, quoteAmount: 2n },
    { beneficiary: BOB, memeAmount: 5n, quoteAmount: 2n },
  ]);
  assert.equal(result.memeDust, 1n);
  assert.equal(result.quoteDust, 1n);
});

test("zero eligible holders never grant historical funds to a made-up recipient", () => {
  assert.deepEqual(allocateHolderRewards([], 10n, 20n), {
    allocations: [],
    memeDust: 10n,
    quoteDust: 20n,
  });
});

for (const version of [2, 3] as const)
  test(`odd-sized v${version} tree verifies all leaves and binds recipient, amount, vault and round`, () => {
    const manifest = buildRewardManifest({
      version,
      vaultId: "0xd",
      number: 0n,
      startCheckpoint: 10n,
      endCheckpoint: 20n,
      allocations: [ALICE, BOB, normalizeSuiAddress("0xc")].map(
        (beneficiary) => ({ beneficiary, memeAmount: 10n, quoteAmount: 20n }),
      ),
    });
    for (const allocation of manifest.allocations) {
      assert.equal(verifyRewardProof(manifest, allocation), true);
      assert.equal(
        verifyRewardProof(manifest, { ...allocation, quoteAmount: "19" }),
        false,
      );
      assert.equal(
        verifyRewardProof({ ...manifest, number: "1" }, allocation),
        false,
      );
      assert.equal(
        verifyRewardProof(
          { ...manifest, vaultId: normalizeSuiAddress("0xe") },
          allocation,
        ),
        false,
      );
    }
    assert.equal(manifest.memeAmount, "30");
    assert.equal(manifest.quoteAmount, "60");
  });

test("a manifest rejects duplicate beneficiaries and zero allocations", () => {
  const options = {
    version: 3 as const,
    vaultId: "0xd",
    number: 0n,
    startCheckpoint: 0n,
    endCheckpoint: 1n,
  };
  assert.throws(
    () =>
      buildRewardManifest({
        ...options,
        allocations: [
          { beneficiary: ALICE, memeAmount: 1n, quoteAmount: 0n },
          { beneficiary: ALICE, memeAmount: 1n, quoteAmount: 0n },
        ],
      }),
    /duplicate/,
  );
  assert.throws(
    () =>
      buildRewardManifest({
        ...options,
        allocations: [{ beneficiary: ALICE, memeAmount: 0n, quoteAmount: 0n }],
      }),
    /nonzero/,
  );
});

test("checkpoint transfers preserve balance-time weight across wallets", () => {
  let ledger = createHolderLedger(MEME, 0n);
  ledger = applyHolderCheckpoint(
    ledger,
    checkpoint(0n, 1000n, [{ address: ALICE, amount: 100n }]),
  );
  ledger = applyHolderCheckpoint(
    ledger,
    checkpoint(1n, 2000n, [
      { address: ALICE, amount: -40n },
      { address: BOB, amount: 40n },
    ]),
  );
  ledger = applyHolderCheckpoint(ledger, checkpoint(2n, 3000n, []));
  assert.deepEqual(holderWeights(ledger), [
    { address: ALICE, weight: 160000n },
    { address: BOB, weight: 40000n },
  ]);
  assert.deepEqual(holderWeights(ledger, [ALICE]), [
    { address: BOB, weight: 40000n },
  ]);
  const reset = resetHolderWeights(ledger);
  assert.deepEqual(holderWeights(reset), []);
  const next = applyHolderCheckpoint(reset, checkpoint(3n, 4000n, []));
  assert.deepEqual(holderWeights(next), [
    { address: ALICE, weight: 60000n },
    { address: BOB, weight: 40000n },
  ]);
});

test("same-checkpoint changes net before balance checks and receive no extra duration", () => {
  const ledger = applyHolderCheckpoint(
    createHolderLedger(MEME, 0n),
    checkpoint(0n, 1000n, [
      { address: ALICE, amount: -50n },
      { address: ALICE, amount: 50n },
    ]),
  );
  assert.deepEqual(holderWeights(ledger), []);
});

test("replay rejects missing, duplicate, forked and backwards-time checkpoints without mutating state", () => {
  const ledger = applyHolderCheckpoint(
    createHolderLedger(MEME, 0n),
    checkpoint(0n, 1000n, [{ address: ALICE, amount: 100n }]),
  );
  const before = JSON.stringify(ledger);
  assert.throws(
    () => applyHolderCheckpoint(ledger, checkpoint(2n, 2000n, [])),
    /sequence/,
  );
  assert.throws(
    () => applyHolderCheckpoint(ledger, checkpoint(0n, 1000n, [])),
    /sequence/,
  );
  assert.throws(
    () =>
      applyHolderCheckpoint(ledger, {
        ...checkpoint(1n, 2000n, []),
        previousDigest: "wrong",
      }),
    /digest/,
  );
  assert.throws(
    () => applyHolderCheckpoint(ledger, checkpoint(1n, 999n, [])),
    /timestamp/,
  );
  assert.throws(
    () =>
      applyHolderCheckpoint(
        ledger,
        checkpoint(1n, 2000n, [{ address: ALICE, amount: -101n }]),
      ),
    /negative/,
  );
  assert.equal(JSON.stringify(ledger), before);
});

test("holder ordering and manifest commitments do not depend on host collation", (t) => {
  t.mock.method(String.prototype, "localeCompare", () => {
    throw new Error(
      "locale-sensitive comparison is not a commitment primitive",
    );
  });
  const addresses = ["0xff", "0xa0", "0x10", "0x9", "0x1"].map((address) =>
    normalizeSuiAddress(address),
  );
  const expected = ["0x1", "0x9", "0x10", "0xa0", "0xff"].map((address) =>
    normalizeSuiAddress(address),
  );
  let ledger = createHolderLedger(MEME, 0n);
  ledger = applyHolderCheckpoint(
    ledger,
    checkpoint(
      0n,
      0n,
      addresses.map((address) => ({ address, amount: 1n })),
    ),
  );
  ledger = applyHolderCheckpoint(ledger, checkpoint(1n, 1000n, []));
  const weights = holderWeights(ledger);
  assert.deepEqual(
    weights.map((holder) => holder.address),
    expected,
  );
  const allocation = allocateHolderRewards([...weights].reverse(), 100n, 100n);
  assert.deepEqual(
    allocation.allocations.map((item) => item.beneficiary),
    expected,
  );
  const manifest = buildRewardManifest({
    version: 3,
    vaultId: "0xd",
    number: 0n,
    startCheckpoint: 0n,
    endCheckpoint: 1n,
    allocations: [...allocation.allocations].reverse(),
  });
  assert.deepEqual(
    manifest.allocations.map((item) => item.beneficiary),
    expected,
  );
});
