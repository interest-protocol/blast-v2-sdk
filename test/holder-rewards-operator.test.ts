import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { packageVersionBcs } from "@interest-protocol/blast-admin-sdk/state";
import type { RewardManifest } from "@interest-protocol/blast-core/rewards/allocations";
import {
  buildRewardManifest,
  validateRewardManifest,
} from "@interest-protocol/blast-core/rewards/allocations";
import {
  createHolderLedger,
  resetHolderWeights,
} from "@interest-protocol/blast-core/rewards/holders";
import type { HolderRewardsStore } from "@interest-protocol/blast-holder-rewards-sdk/operator";
import { holderRewardsOperator } from "@interest-protocol/blast-holder-rewards-sdk/operator";
import { roundBcs, vaultBcs } from "@interest-protocol/blast-vault-sdk/state";
import type { VaultDeployment } from "@interest-protocol/blast-vault-sdk/transactions";
import { bcs } from "@mysten/sui/bcs";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { fromBase64, fromHex, normalizeSuiAddress } from "@mysten/sui/utils";
import { withOperatorLock, writeOperatorJson } from "../operator/file-store.ts";
import { runHolderRewardsOperator } from "../operator/holder-rewards.ts";

test("operator writes complete atomic state and refuses a concurrent writer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blast-holder-rewards-"));
  try {
    await withOperatorLock(dir, async () => {
      await assert.rejects(() => withOperatorLock(dir, async () => {}), /lock/);
      await writeOperatorJson(join(dir, "state.json"), {
        amount: 9007199254740993n,
      });
      assert.equal(
        JSON.parse(await readFile(join(dir, "state.json"), "utf8")).amount,
        "9007199254740993",
      );
    });
    await withOperatorLock(dir, async () => {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SDK operator checks the chain inside the caller's store lock", async (t) => {
  const events: string[] = [];
  const store: HolderRewardsStore = {
    read: async () => undefined,
    write: async () => {},
    remove: async () => {},
    async withLock(action) {
      events.push("lock");
      try {
        return await action();
      } finally {
        events.push("unlock");
      }
    },
  };
  const client = new SuiGrpcClient({
    baseUrl: "http://127.0.0.1:0",
    network: "mainnet",
  });
  t.mock.method(
    Object.getPrototypeOf(client.ledgerService),
    "getServiceInfo",
    () => {
      events.push("rpc");
      return { response: Promise.resolve({ chainId: "another-genesis" }) };
    },
  );
  const operator = holderRewardsOperator(
    client,
    {
      chainId: "test-genesis",
      vault: {} as VaultDeployment,
      vaultId: "0xd",
    },
    store,
  );
  await assert.rejects(() => operator.index(1n), /chain/);
  assert.deepEqual(events, ["lock", "rpc", "unlock"]);
});

/**
 * One round from indexing to relay. `packageVersion` is the vault package's
 * live version when the round is prepared. `upgrade` moves it from 1 to 2
 * mid-round: `"scheduled"` after version 1 scheduled the round, before it is
 * published; `"published"` after version 1 published it.
 */
async function roundJourney(
  t: TestContext,
  options: {
    skippedDay: boolean;
    roundDelayMs: bigint;
    packageVersion: bigint;
    upgrade?: "scheduled" | "published";
  },
) {
  const { skippedDay, roundDelayMs, upgrade } = options;
  let { packageVersion } = options;
  const dir = await mkdtemp(join(tmpdir(), "blast-holder-rewards-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const address = normalizeSuiAddress;
  const memeType = `${address("0x42")}::meme::MEME`;
  const quoteType = `${address("0x2")}::sui::SUI`;
  const alice = address("0xa");
  const bob = address("0xb");
  const vaultId = address("0xd");
  const roundId = address("0xc");
  const originalPackageId = address("0x99");
  const packageId = address("0x100");
  const corePackageId = address("0xc0e");
  const adminPackageId = address("0xad");
  const packageVersionId = address("0x95");
  const shared = (objectId: string) => ({
    objectId: address(objectId),
    initialSharedVersion: "1",
  });
  const uid = (id: string) => ({ id: { bytes: address(id) } });
  const configPath = join(dir, "config.json");
  const pendingPath = join(dir, "pending.json");
  const readJson = async (path: string) =>
    JSON.parse(await readFile(path, "utf8"));
  const run = (command: string, ...args: string[]) =>
    runHolderRewardsOperator([
      command,
      "--config",
      configPath,
      "--dir",
      dir,
      ...args,
    ]);
  const config = {
    grpcUrl: "http://127.0.0.1:0",
    network: "mainnet",
    chainId: "test-genesis",
    vault: {
      packageId,
      originalPackageId,
      registry: shared("0x90"),
      packageVersion: shared("0x95"),
      packageAdmin: shared("0x96"),
      core: {
        packageId: corePackageId,
        originalPackageId: corePackageId,
        treasury: shared("0x97"),
      },
      admin: { packageId: adminPackageId, acl: shared("0x93") },
    },
    vaultId,
    adminCapId: address("0x94"),
    sender: alice,
  };
  await writeOperatorJson(configPath, config);
  await writeOperatorJson(join(dir, "state.json"), {
    chainId: "test-genesis",
    vaultId,
    activationCheckpoint: "0",
    ledger: createHolderLedger(memeType, 0n),
  });
  const client = new SuiGrpcClient({
    baseUrl: "http://127.0.0.1:0",
    network: "mainnet",
  });
  const ledgerPrototype = Object.getPrototypeOf(client.ledgerService);
  let published: RewardManifest | undefined;
  let scheduled: RewardManifest | undefined;
  /** Whether the bytecode that published the round marked it a Merkle-sum round. */
  let publishedSumTree = false;
  let previousEnd = skippedDay ? 0n : null;
  const number = skippedDay ? 1n : 0n;
  t.mock.method(console, "log", () => {});
  t.mock.method(ledgerPrototype, "getServiceInfo", () => ({
    response: Promise.resolve({
      chainId: "test-genesis",
      checkpointHeight: 2n,
    }),
  }));
  t.mock.method(
    ledgerPrototype,
    "getCheckpoint",
    (request: { checkpointId: { sequenceNumber: bigint } }) => {
      const sequence = request.checkpointId.sequenceNumber;
      const changes =
        sequence === 0n
          ? [
              { address: alice, amount: "300" },
              { address: bob, amount: "100" },
            ]
          : [];
      return {
        response: Promise.resolve({
          checkpoint: {
            sequenceNumber: sequence,
            digest: `cp-${sequence}`,
            summary: {
              previousDigest:
                sequence === 0n ? undefined : `cp-${sequence - 1n}`,
              timestamp: { seconds: sequence + 1n, nanos: 0 },
            },
            contents: { transactions: [{ transaction: `tx-${sequence}` }] },
            transactions: [
              {
                digest: `tx-${sequence}`,
                balanceChanges: changes.map((change) => ({
                  ...change,
                  coinType: memeType,
                })),
              },
            ],
          },
        }),
      };
    },
  );
  /** The vault's BCS: funded until the round publishes, then advanced past it. */
  const vaultContent = () =>
    vaultBcs
      .serialize({
        id: uid(vaultId),
        terms: {
          origin: address("0x20"),
          packageWitness: `${address("0x30").slice(2)}::blast_presale_package::PackageWitness`,
          feeSplit: {
            routes: [{ destination: { kind: "HolderRewards" }, bps: 10_000n }],
          },
          protocolMemeBps: 0n,
          protocolQuoteBps: 0n,
          partnerId: null,
          residuals: "Owner",
        },
        venue: `${address("0x30").slice(2)}::venue::Venue`,
        pool_id: address("0x22"),
        fee_split: {
          parent: vaultId,
          key: null,
          value: {
            routes: [{ destination: { kind: "HolderRewards" }, bps: 10_000n }],
          },
          delay_ms: 172_800_000n,
          pending: null,
        },
        protocol_bps: {
          parent: vaultId,
          key: null,
          value: { meme_bps: 0n, quote_bps: 0n },
          delay_ms: 172_800_000n,
          pending: null,
        },
        protocol: {
          packageWitness: `${address("0x30").slice(2)}::blast_presale_package::PackageWitness`,
          // The vault's own protocol ledger names the vault as its origin.
          origin: vaultId,
          partnerId: null,
          meme: 0n,
          quote: 0n,
          sui: 0n,
        },
        owner_meme: 0n,
        owner_quote: 0n,
        auto_lp_meme: 0n,
        auto_lp_quote: 0n,
        rewards_meme: published ? 0n : 400n,
        rewards_quote: published ? 0n : 800n,
        burn_quote: 0n,
        next_round: published ? number + 1n : number,
        last_checkpoint: published ? 2n : previousEnd,
        round_publication: {
          parent: vaultId,
          key: null,
          delay_ms: roundDelayMs,
          pending: scheduled
            ? {
                value: {
                  kind: "Action",
                  action: {
                    number,
                    start_checkpoint: 0n,
                    end_checkpoint: 2n,
                    root: scheduled.root,
                    manifest_digest: scheduled.manifestDigest,
                    leaf_count: 2n,
                    meme_amount: 400n,
                    quote_amount: 800n,
                    gas_reserve_amount: 0n,
                    claim_window_duration_ms: 604_800_000n,
                    expected_treasury: address("0xc0"),
                  },
                },
                delay_ms: roundDelayMs,
                ready_at_ms: 0n,
              }
            : null,
        },
      })
      .toBytes();
  t.mock.method(
    Object.getPrototypeOf(client.core),
    "getObject",
    async (request: { objectId: string }) => {
      const base = {
        objectId: request.objectId,
        owner: { $kind: "Shared", Shared: { initialSharedVersion: "1" } },
      };
      if (request.objectId === packageVersionId)
        return {
          object: {
            ...base,
            type: `${adminPackageId}::package_version::PackageVersion<${originalPackageId}::blast_vault_package::BLAST_VAULT_PACKAGE>`,
            content: packageVersionBcs
              .serialize({
                id: uid(packageVersionId),
                valid_pause_bits: 1,
                paused: 0,
                package_witness: `${originalPackageId.slice(2)}::blast_vault_package::PackageWitness`,
                version: packageVersion,
              })
              .toBytes(),
          },
        };
      if (request.objectId === vaultId)
        return {
          object: {
            ...base,
            type: `${originalPackageId}::vault::Vault<${memeType},${quoteType}>`,
            content: vaultContent(),
          },
        };
      assert.equal(request.objectId, roundId);
      assert.ok(published);
      return {
        object: {
          ...base,
          type: `${originalPackageId}::holder_rewards::Round<${memeType},${quoteType}>`,
          content: roundBcs
            .serialize({
              id: uid(roundId),
              vault_id: vaultId,
              number,
              claim_deadline_at_ms: 9_999_999_999_999n,
              root: published.root,
              leaf_count: 2n,
              claimed_bitmap: [1n],
              meme: 100n,
              quote: 200n,
              treasury: address("0x7ea5"),
              gas_reserve: null,
            })
            .toBytes(),
        },
      };
    },
  );
  // Only the round's dynamic fields are listed: `SumTreeKey` marks a Merkle-sum round.
  t.mock.method(
    Object.getPrototypeOf(client.core),
    "listDynamicFields",
    async (request: { parentId: string }) => {
      assert.equal(request.parentId, roundId);
      return {
        hasNextPage: false,
        cursor: null,
        dynamicFields: publishedSumTree
          ? [
              {
                $kind: "DynamicField",
                name: {
                  type: `${packageId}::holder_rewards::SumTreeKey`,
                  bcs: new Uint8Array([0]),
                },
              },
            ]
          : [],
      };
    },
  );
  /** A pure argument of one Move call of a written transaction file. */
  const pureArgument = (tx: Transaction, command: number, argument: number) => {
    const reference =
      tx.getData().commands[command]?.MoveCall?.arguments[argument];
    assert.ok(reference?.$kind === "Input");
    const input = tx.getData().inputs[reference.Input];
    assert.ok(input?.$kind === "Pure");
    return fromBase64(input.Pure.bytes);
  };
  const proofBcs = bcs.vector(bcs.vector(bcs.u8()));
  const proofBytes = (proof: string[]) =>
    proof.map((sibling) => Array.from(fromHex(sibling)));

  if (skippedDay) {
    await run("index", "--until", "1");
    const statePath = join(dir, "state.json");
    const state = await readJson(statePath);
    await writeOperatorJson(statePath, {
      ...state,
      ledger: resetHolderWeights(state.ledger),
    });
  }
  await run("index", "--until", "2");
  if (skippedDay) {
    previousEnd = 2n;
    await assert.rejects(() => run("prepare"), /ledger interval/);
    previousEnd = 0n;
  }
  await run("prepare");
  const prepared = (await readJson(pendingPath)) as RewardManifest;
  // The manifest follows the vault package's live version.
  const proven = packageVersion >= 2n;
  assert.equal(prepared.version, proven ? 3 : 2);
  assert.ok(
    prepared.allocations.every((allocation) =>
      allocation.proof.every((entry) => entry.length === (proven ? 96 : 64)),
    ),
  );
  assert.deepEqual(
    await readJson(join(dir, "rounds", number.toString(), "manifest.json")),
    prepared,
  );
  await run("inspect");
  const inspected = await readJson(join(dir, "inspect.json"));
  assert.equal(inspected.packageVersion, packageVersion.toString());
  assert.equal(inspected.manifestVersion, prepared.version);
  assert.equal(prepared.number, number.toString());
  assert.equal(prepared.startCheckpoint, skippedDay ? "1" : "0");
  assert.equal(prepared.endCheckpoint, "2");
  validateRewardManifest(prepared);
  assert.throws(() =>
    validateRewardManifest({ ...prepared, version: 1 } as never),
  );
  assert.deepEqual(
    prepared.allocations.map(({ beneficiary, memeAmount, quoteAmount }) => ({
      beneficiary,
      memeAmount,
      quoteAmount,
    })),
    [
      { beneficiary: alice, memeAmount: "300", quoteAmount: "600" },
      { beneficiary: bob, memeAmount: "100", quoteAmount: "200" },
    ],
  );
  await assert.rejects(() => run("publish-tx"), /claimWindowMs/);
  await writeOperatorJson(configPath, {
    ...config,
    claimWindowMs: "604800000",
    gasReserveAmount: "0",
  });
  await assert.rejects(() => run("publish-tx"), /expectedTreasury/);
  await writeOperatorJson(configPath, {
    ...config,
    claimWindowMs: "604800000",
    gasReserveAmount: "0",
    expectedTreasury: address("0xc0"),
  });
  await run("publish-tx");
  const publishTx = Transaction.from(
    (await readJson(join(dir, "publish-tx.json"))).transaction,
  );
  const calls = () =>
    publishTx.getData().commands.map((command) => command.MoveCall?.function);
  // At a zero round notice one PTB schedules and publishes.
  const schedule = proven ? "schedule_proven_round" : "schedule_round";
  assert.deepEqual(
    calls(),
    roundDelayMs === 0n
      ? ["sign_in", schedule, "publish_round"]
      : ["sign_in", schedule],
  );
  const signIn = publishTx.getData().commands[0]?.MoveCall;
  assert.deepEqual(signIn?.typeArguments, [
    `${corePackageId}::blast_domain::RewardsAdmin`,
  ]);
  const call = publishTx.getData().commands[1]?.MoveCall;
  assert.equal(call?.package, packageId);
  assert.equal(call?.module, "holder_rewards");
  const windowArgument = call?.arguments[12];
  assert.ok(windowArgument?.$kind === "Input");
  const windowInput = publishTx.getData().inputs[windowArgument.Input];
  assert.ok(windowInput?.$kind === "Pure");
  assert.equal(
    BigInt(bcs.u64().parse(fromBase64(windowInput.Pure.bytes))),
    604_800_000n,
  );
  /** `schedule_proven_round` ends with the last leaf, bob's, and its proof. */
  const assertLastLeaf = (tx: Transaction, manifest: RewardManifest) => {
    const last = manifest.allocations.at(-1);
    assert.ok(last);
    assert.equal(tx.getData().commands[1]?.MoveCall?.arguments.length, 19);
    assert.equal(bcs.Address.parse(pureArgument(tx, 1, 14)), bob);
    assert.equal(BigInt(bcs.u64().parse(pureArgument(tx, 1, 15))), 100n);
    assert.equal(BigInt(bcs.u64().parse(pureArgument(tx, 1, 16))), 200n);
    assert.deepEqual(
      proofBcs.parse(pureArgument(tx, 1, 17)),
      proofBytes(last.proof),
    );
    assert.deepEqual(
      bcs.vector(bcs.u8()).parse(pureArgument(tx, 1, 6)),
      Array.from(fromHex(manifest.root)),
    );
  };
  if (proven) assertLastLeaf(publishTx, prepared);
  else assert.equal(call?.arguments.length, 15);
  let manifest = prepared;
  if (upgrade === "scheduled") {
    // Version 1 scheduled the plain round; the upgrade lands before it is published.
    scheduled = prepared;
    packageVersion = 2n;
    await assert.rejects(
      () => run("publish-tx"),
      /manifest version 2 cannot be scheduled: vault package version 2 takes manifest version 3; prepare the round again/,
    );
    // `prepare` replaces the manifest the upgraded vault can no longer schedule.
    await run("prepare");
    manifest = (await readJson(pendingPath)) as RewardManifest;
    assert.equal(manifest.version, 3);
    assert.equal(manifest.manifestDigest, prepared.manifestDigest);
    assert.notEqual(manifest.root, prepared.root);
    // The replaced manifest and its accounting are kept, not overwritten.
    const kept = join(
      dir,
      "rounds",
      prepared.number.toString(),
      "superseded-v2",
    );
    assert.deepEqual(await readJson(join(kept, "manifest.json")), prepared);
    assert.ok(await readJson(join(kept, "accounting.json")));
    await assert.rejects(() => run("prepare"), /already exists/);
    // The slot still holds the plain root under the same manifest digest: schedule again.
    await run("publish-tx");
    const rescheduled = Transaction.from(
      (await readJson(join(dir, "publish-tx.json"))).transaction,
    );
    assert.deepEqual(
      rescheduled
        .getData()
        .commands.map((command) => command.MoveCall?.function),
      ["sign_in", "schedule_proven_round"],
    );
    assertLastLeaf(rescheduled, manifest);
  }
  if (roundDelayMs !== 0n) {
    // Once scheduled, rerunning builds only the permissionless publication.
    scheduled = manifest;
    await run("publish-tx");
    const publication = Transaction.from(
      (await readJson(join(dir, "publish-tx.json"))).transaction,
    );
    assert.deepEqual(
      publication
        .getData()
        .commands.map((command) => command.MoveCall?.function),
      ["publish_round"],
    );
  }

  published = manifest;
  publishedSumTree = packageVersion >= 2n;
  if (upgrade === "published") {
    // The upgrade lands after version 1 published the round: it stays a plain round.
    packageVersion = 2n;
    // A published round is advanced, never replaced.
    await assert.rejects(() => run("prepare"), /already exists/);
  }
  await run("advance", "--round", roundId);
  await run(
    "relay",
    "--round",
    roundId,
    "--manifest",
    join(dir, "rounds", number.toString(), "manifest.json"),
  );
  const relayTx = Transaction.from(
    (await readJson(join(dir, "rounds", number.toString(), "relay-1.json")))
      .transaction,
  );
  assert.deepEqual(
    relayTx
      .getData()
      .commands.map((command) => [
        command.MoveCall?.module,
        command.MoveCall?.function,
      ]),
    [["holder_rewards", "claim"]],
  );
  // Leaf 0 is paid; leaf 1's proof goes out as the round's tree takes it:
  // 48-byte entries for a Merkle-sum round, 32-byte siblings otherwise.
  const unpaid = manifest.allocations[1];
  assert.ok(unpaid);
  assert.equal(unpaid.proof[0]?.length, publishedSumTree ? 96 : 64);
  assert.deepEqual(
    proofBcs.parse(pureArgument(relayTx, 0, 6)),
    proofBytes(unpaid.proof),
  );
  // A manifest of the other tree never relays against this round.
  const other = buildRewardManifest({
    version: publishedSumTree ? 2 : 3,
    vaultId,
    number,
    startCheckpoint: BigInt(manifest.startCheckpoint),
    endCheckpoint: BigInt(manifest.endCheckpoint),
    allocations: manifest.allocations.map((allocation) => ({
      beneficiary: allocation.beneficiary,
      memeAmount: BigInt(allocation.memeAmount),
      quoteAmount: BigInt(allocation.quoteAmount),
    })),
  });
  const otherPath = join(dir, "other-manifest.json");
  await writeOperatorJson(otherPath, other);
  await assert.rejects(
    () => run("relay", "--round", roundId, "--manifest", otherPath),
    /does not match the published round/,
  );
}

for (const packageVersion of [1n, 2n]) {
  const tree =
    packageVersion === 1n
      ? "a plain round on vault version 1"
      : "a Merkle-sum round on vault version 2";
  for (const skippedDay of [false, true]) {
    test(`CLI runs ${tree} ${skippedDay ? "after a skipped day" : "from activation"} at a zero round notice`, (t) =>
      roundJourney(t, { skippedDay, roundDelayMs: 0n, packageVersion }));
  }

  test(`CLI schedules, then publishes, ${tree} behind the vault's round notice`, (t) =>
    roundJourney(t, {
      skippedDay: false,
      roundDelayMs: 7_200_000n,
      packageVersion,
    }));
}

test("CLI prepares and schedules again when the vault upgrades over a scheduled plain round", (t) =>
  roundJourney(t, {
    skippedDay: false,
    roundDelayMs: 7_200_000n,
    packageVersion: 1n,
    upgrade: "scheduled",
  }));

test("CLI still relays 32-byte proofs for a round version 1 published before the upgrade", (t) =>
  roundJourney(t, {
    skippedDay: false,
    roundDelayMs: 0n,
    packageVersion: 1n,
    upgrade: "published",
  }));
