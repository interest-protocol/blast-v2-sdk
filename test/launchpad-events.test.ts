import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { DelayedEventKind } from "@interest-protocol/blast-admin-sdk/events";
import {
  delayedEventBcs,
  delayedEventModule,
} from "@interest-protocol/blast-admin-sdk/events";
import {
  decodeProtocolFeesPaid,
  protocolFeesPaidBcs,
} from "@interest-protocol/blast-core/protocol-fees";
import type {
  LaunchpadEventKind,
  LaunchpadEventPackageIdentity,
} from "@interest-protocol/blast-launchpad-sdk/events";
import {
  decodeLaunchpadDelayedEvent,
  decodeLaunchpadEvent,
  launchpadDelayedKeys,
  launchpadEventBcs,
  launchpadEventSpecs,
} from "@interest-protocol/blast-launchpad-sdk/events";
import {
  createLaunchpadEventProjection,
  reduceLaunchpadEvent,
} from "@interest-protocol/blast-launchpad-sdk/reducer";
import { decodeLaunchObject } from "@interest-protocol/blast-launchpad-sdk/state";
import type { BcsType } from "@mysten/sui/bcs";
import type { SuiClientTypes } from "@mysten/sui/client";
import { normalizeStructTag, normalizeSuiObjectId } from "@mysten/sui/utils";
import { orderedEventFields } from "./abi.ts";
import type { LaunchpadFixture } from "./fixtures/launchpad-68db57b.ts";
import {
  FIXTURE_PACKAGE_ID,
  LAUNCHPAD_FIXTURE_HEX,
  launchpadFixture,
} from "./fixtures/launchpad-68db57b.ts";

const packages: LaunchpadEventPackageIdentity = {
  originalPackageId: "0x122",
};
const CORE = "0xc0";
const MEME = "0xa::meme::MEME";
const QUOTE = "0x2::sui::SUI";
const samplePlan = {
  curveMemeBps: 8_000n,
  lpMemeBps: 2_000n,
  lpQuoteBps: 10_000n,
  protocolMemeBps: 0n,
  protocolQuoteBps: 0n,
  recipients: [],
};
const sampleSplit = {
  routes: [{ destination: { kind: "Owner" }, bps: 10_000n }],
};

test("decodes and idempotently reduces every frozen launchpad event", () => {
  const frozenSpecs = readFrozenLaunchpadEventSpecs();
  assert.deepEqual(
    orderedEventFields(
      Object.fromEntries(
        Object.keys(frozenSpecs).map((kind) => [
          kind,
          launchpadEventSpecs[kind as LaunchpadEventKind],
        ]),
      ),
    ),
    orderedEventFields(frozenSpecs),
  );
  const kinds = Object.keys(frozenSpecs) as LaunchpadEventKind[];
  assert.equal(kinds.length, 18);

  let projection = createLaunchpadEventProjection();
  for (const [eventIndex, kind] of orderedForReplay(kinds).entries()) {
    const event = decodeLaunchpadEvent(
      suiEvent(kind, {}, eventIndex),
      packages,
    );
    assert.equal(event.kind, kind);
    assert.equal(event.position.checkpoint, 9n);
    assert.equal(event.position.eventIndex, eventIndex);

    const next = reduceLaunchpadEvent(projection, event);
    assert.equal(next.eventCounts[kind], 1);
    assert.equal(reduceLaunchpadEvent(next, event), next);
    projection = next;
  }
});

test("replays lifecycle, reserves, and fees from ordered events", () => {
  const plan = {
    curveMemeBps: 7_000n,
    lpMemeBps: 2_000n,
    lpQuoteBps: 9_000n,
    protocolMemeBps: 500n,
    protocolQuoteBps: 500n,
    recipients: [
      {
        recipient: { destination: "0xb", vestingTerms: null },
        memeBps: 500n,
        quoteBps: 500n,
      },
    ],
  };
  const fees = (
    protocolMeme: bigint,
    creatorMeme: bigint,
    protocolQuote: bigint,
    creatorQuote: bigint,
  ) => ({
    protocol_meme_fee: protocolMeme,
    creator_meme_fee: creatorMeme,
    protocol_quote_fee: protocolQuote,
    creator_quote_fee: creatorQuote,
  });
  // Zero decimals: the atomic supply is one billion.
  const events = [
    decoded("LaunchTicketCreated", { ticket_id: "0xb", decimals: 0 }, 0),
    decoded(
      "LaunchCreated",
      {
        launch_id: "0xc",
        ticket_id: "0xb",
        venue: "0xb0::cetus::Venue",
        lp_fee_split: sampleSplit,
        graduation_target: 200n,
        allocation_plan: plan,
        opening_round_ms: 0n,
        creation_fee: 1_001n,
        partner_id: "0x9a",
      },
      1,
    ),
    decoded(
      "Bought",
      {
        launch_id: "0xc",
        meme_reserve: 740_000_000n,
        real_quote_reserve: 10n,
        ...fees(1n, 1n, 1n, 1n),
      },
      2,
    ),
    decoded("LaunchShared", { launch_id: "0xc", public_start_ms: 1_000n }, 3),
    decoded(
      "Bought",
      {
        launch_id: "0xc",
        meme_reserve: 700_000_000n,
        real_quote_reserve: 100n,
        ...fees(2n, 3n, 4n, 5n),
      },
      4,
    ),
    decoded(
      "Sold",
      {
        launch_id: "0xc",
        meme_reserve: 720_000_000n,
        real_quote_reserve: 80n,
        pending_burn: 12n,
        ...fees(4n, 4n, 4n, 4n),
      },
      5,
    ),
    decoded(
      "Bought",
      {
        launch_id: "0xc",
        meme_reserve: 600_000_000n,
        real_quote_reserve: 200n,
        ...fees(4n, 4n, 4n, 4n),
      },
      6,
    ),
    decoded(
      "CreatorFeesClaimed",
      { launch_id: "0xc", meme_amount: 11n, quote_amount: 13n },
      7,
    ),
    decoded(
      "MigrationAllocationPaid",
      {
        launch_id: "0xc",
        destination: "0xb",
        meme_amount: 50_000_000n,
        quote_amount: 10n,
        meme_vesting_id: null,
        quote_vesting_id: null,
      },
      8,
    ),
    decoded(
      "ProtocolFeesAccrued",
      { launch_id: "0xc", meme_amount: 50_000_000n, quote_amount: 10n },
      9,
    ),
    decoded(
      "Migrated",
      {
        launch_id: "0xc",
        meme_amount: 200_000_000n,
        quote_amount: 180n,
        disposed_meme: 600_000_012n,
        total_supply_after: 399_999_988n,
      },
      10,
    ),
    protocolFeesPaid(
      {
        origin: "0xc",
        meme_amount: 30_000_007n,
        quote_amount: 13n,
        sui_amount: 601n,
        partner_meme_amount: 20_000_004n,
        partner_quote_amount: 8n,
        partner_sui_amount: 400n,
      },
      11,
    ),
  ];

  const states = events.map((_, index) =>
    events
      .slice(0, index + 1)
      .reduce(reduceLaunchpadEvent, createLaunchpadEventProjection()),
  );
  const launchId = normalizeSuiObjectId("0xc");
  const created = states[1]?.launches[launchId];
  assert.equal(created?.atomicSupply, 1_000_000_000n);
  assert.deepEqual(created?.memeAmounts, {
    curve: 700_000_000n,
    lp: 200_000_000n,
    protocol: 50_000_000n,
    recipients: [50_000_000n],
  });
  assert.equal(created?.lifecycle, "Live");
  assert.equal(created?.memeReserve, 700_000_000n);
  assert.equal(created?.allocatedMeme, 300_000_000n);
  assert.equal(created?.graduationTarget, 200n);
  assert.equal(created?.venue, normalizeStructTag("0xb0::cetus::Venue"));
  assert.equal(created?.quoteType, normalizeStructTag(QUOTE));
  assert.equal(created?.memeType, normalizeStructTag(MEME));
  assert.equal(created?.creationFee, 1_001n);
  assert.equal(created?.protocolSuiFees, 1_001n);
  assert.equal(created?.partnerId, normalizeSuiObjectId("0x9a"));
  assert.equal(states[2]?.launches[launchId]?.publicStartMs, null);
  const shared = states[3]?.launches[launchId];
  assert.equal(shared?.publicStartMs, 1_000n);
  assert.equal(states[5]?.launches[launchId]?.pendingBurn, 12n);
  assert.equal(states[6]?.launches[launchId]?.lifecycle, "MigrationReady");
  const paid = states[8]?.launches[launchId];
  assert.equal(paid?.lifecycle, "Migrated");
  assert.equal(paid?.allocatedMeme, 250_000_000n);
  assert.equal(paid?.realQuoteReserve, 190n);
  const beforeMigration = states[9];
  assert.ok(beforeMigration);
  const retained = reduceLaunchpadEvent(
    beforeMigration,
    decoded(
      "Migrated",
      {
        launch_id: "0xc",
        meme_amount: 200_000_000n,
        quote_amount: 180n,
        disposed_meme: 12n,
        total_supply_after: 999_999_988n,
      },
      10,
    ),
  ).launches[launchId];
  assert.equal(retained?.lifecycle, "Migrated");
  assert.equal(retained?.memeReserve, 600_000_000n);
  assert.equal(retained?.pendingBurn, 0n);
  assert.equal(retained?.realQuoteReserve, 0n);
  assert.equal(states[10]?.launches[launchId]?.memeReserve, 0n);

  const accrued = beforeMigration.launches[launchId];
  assert.equal(accrued?.allocatedMeme, 200_000_000n);
  assert.equal(accrued?.realQuoteReserve, 180n);
  assert.equal(accrued?.protocolMemeFees, 50_000_011n);
  assert.equal(accrued?.protocolQuoteFees, 23n);
  assert.deepEqual(accrued?.protocolMigrationFee, {
    meme: 50_000_000n,
    quote: 10n,
  });
  assert.deepEqual(paid?.allocationPayments, [
    {
      destination: normalizeSuiObjectId("0xb"),
      meme: 50_000_000n,
      quote: 10n,
      memeVestingId: null,
      quoteVestingId: null,
    },
  ]);

  const claimed = events.at(-1);
  assert.equal(claimed?.source, "core");
  // Core events count nowhere in the launchpad's event counts.
  assert.equal(
    Object.values(states.at(-1)?.eventCounts ?? {}).reduce((a, b) => a + b),
    11,
  );

  const launch = states.at(-1)?.launches[launchId];
  assert.ok(launch);
  assert.equal(launch.lifecycle, "Migrated");
  assert.equal(launch.memeReserve, 0n);
  assert.equal(launch.realQuoteReserve, 0n);
  assert.equal(launch.pendingBurn, 0n);
  assert.equal(launch.allocatedMeme, 0n);
  assert.equal(launch.creatorMemeFees, 0n);
  assert.equal(launch.creatorQuoteFees, 0n);
  assert.equal(launch.protocolMemeFees, 0n);
  assert.equal(launch.protocolQuoteFees, 0n);
  assert.equal(launch.protocolSuiFees, 0n);
  assert.deepEqual(launch.migration, {
    meme: 200_000_000n,
    quote: 180n,
    disposedMeme: 600_000_012n,
    totalSupplyAfter: 399_999_988n,
  });
});

test("replays an opening round from bids to deliveries", () => {
  const bid = (sender: string, quote: bigint, bids: bigint, index: number) => {
    const event = suiEvent(
      "OpeningRoundJoined",
      { launch_id: "0xc", quote_amount: quote, bids },
      index,
    );
    return decodeLaunchpadEvent({ ...event, sender }, packages);
  };
  const events = [
    decoded("LaunchTicketCreated", { ticket_id: "0xb", decimals: 0 }, 0),
    decoded(
      "LaunchCreated",
      {
        launch_id: "0xc",
        ticket_id: "0xb",
        graduation_target: 1_000n,
        opening_round_ms: 60_000n,
        partner_id: null,
      },
      1,
    ),
    // The creator's bid before share joins the same pot.
    bid("0xa", 300n, 300n, 2),
    decoded("LaunchShared", { launch_id: "0xc", public_start_ms: 1_000n }, 3),
    bid("0xb", 100n, 400n, 4),
    bid("0xa", 100n, 500n, 5),
    decoded(
      "Bought",
      { launch_id: "0xc", meme_reserve: 600n, real_quote_reserve: 495n },
      6,
    ),
    decoded(
      "OpeningRoundSettled",
      { launch_id: "0xc", bids: 500n, meme_amount: 399n, quote_amount: 0n },
      7,
    ),
    decoded(
      "OpeningRoundDelivered",
      {
        launch_id: "0xc",
        bidder: "0xb",
        bid: 100n,
        meme_amount: 79n,
        quote_amount: 0n,
      },
      8,
    ),
  ];
  const states = events.map((_, index) =>
    events
      .slice(0, index + 1)
      .reduce(reduceLaunchpadEvent, createLaunchpadEventProjection()),
  );
  const launchId = normalizeSuiObjectId("0xc");
  assert.equal(states[1]?.launches[launchId]?.lifecycle, "OpeningRound");
  const joined = states[5]?.launches[launchId];
  assert.equal(joined?.lifecycle, "OpeningRound");
  assert.equal(joined?.openingRoundBids, 500n);
  assert.equal(joined?.openingRoundQuote, 500n);
  assert.deepEqual(joined?.openingRoundBidders, {
    [normalizeSuiObjectId("0xa")]: 400n,
    [normalizeSuiObjectId("0xb")]: 100n,
  });
  const settled = states[7]?.launches[launchId];
  assert.equal(settled?.lifecycle, "Live");
  assert.equal(settled?.openingRoundMeme, 399n);
  assert.equal(settled?.openingRoundQuote, 0n);
  const delivered = states[8]?.launches[launchId];
  assert.equal(delivered?.openingRoundBids, 400n);
  assert.equal(delivered?.openingRoundMeme, 320n);
  assert.deepEqual(delivered?.openingRoundBidders, {
    [normalizeSuiObjectId("0xa")]: 400n,
  });

  // A pot that reaches the target settles straight to MigrationReady.
  const graduated = [
    ...events.slice(0, 6),
    decoded(
      "Bought",
      { launch_id: "0xc", meme_reserve: 1n, real_quote_reserve: 1_000n },
      6,
    ),
    decoded(
      "OpeningRoundSettled",
      { launch_id: "0xc", bids: 500n, meme_amount: 900n, quote_amount: 7n },
      7,
    ),
  ].reduce(reduceLaunchpadEvent, createLaunchpadEventProjection());
  assert.equal(graduated.launches[launchId]?.lifecycle, "MigrationReady");
});

test("replays pre-share purchases that reach the graduation target", () => {
  const projection = [
    decoded("LaunchTicketCreated", { ticket_id: "0xb" }, 0),
    decoded(
      "LaunchCreated",
      { launch_id: "0xc", ticket_id: "0xb", graduation_target: 50n },
      1,
    ),
    decoded("Bought", { launch_id: "0xc", real_quote_reserve: 50n }, 2),
  ].reduce(reduceLaunchpadEvent, createLaunchpadEventProjection());
  const launch = projection.launches[normalizeSuiObjectId("0xc")];

  assert.equal(launch?.lifecycle, "MigrationReady");
  assert.equal(launch?.publicStartMs, null);
});

test("replays launch configuration policy", () => {
  const sui = normalizedType("0x2::sui::SUI");
  const venue = normalizedType("0xf::cetus::Venue");
  const admit = { kind: "Admission", member: venue } as const;
  const configured = [
    decoded("QuoteAllowed", { allowed: true }, 0),
    decoded("MemeDecimalsAllowed", { decimals: 8, allowed: true }, 1),
    decoded("MemeDecimalsAllowed", { decimals: 6, allowed: false }, 2),
    delayed(
      "ProtocolAllocation",
      "DelayedApplied",
      {
        previous_value: { memeBps: 250n, quoteBps: 150n },
        value: { memeBps: 100n, quoteBps: 200n },
        delay_ms: 0n,
      },
      3,
    ),
    delayed("Venues", "SetApplied", { change: admit, delay_ms: 0n }, 4),
    delayed(
      "CreationFee",
      "DelayedApplied",
      { previous_value: 0n, value: 1_001n, delay_ms: 0n },
      5,
    ),
    delayed(
      "ProtocolLpFees",
      "DelayedApplied",
      {
        previous_value: { meme_bps: 1_500n, quote_bps: 1_500n },
        value: { meme_bps: 2_000n, quote_bps: 1_000n },
        delay_ms: 0n,
      },
      6,
    ),
    delayed(
      "ProtocolFeeShare",
      "DelayedApplied",
      { previous_value: 5_000n, value: 3_000n, delay_ms: 0n },
      7,
    ),
  ].reduce(reduceLaunchpadEvent, createLaunchpadEventProjection());

  assert.deepEqual(configured.config.quotes, { [sui]: true });
  assert.deepEqual(configured.config.memeDecimals, { 8: true, 9: true });
  assert.deepEqual(configured.config.venues, { [venue]: true });
  assert.deepEqual(configured.config.protocolAllocation, {
    memeBps: 100n,
    quoteBps: 200n,
  });
  assert.equal(configured.config.creationFee, 1_001n);
  assert.deepEqual(configured.config.protocolLpFees, {
    memeBps: 2_000n,
    quoteBps: 1_000n,
  });
  assert.equal(configured.config.protocolFeeShareBps, 3_000n);
  assert.deepEqual(createLaunchpadEventProjection().config.protocolLpFees, {
    memeBps: 1_500n,
    quoteBps: 1_500n,
  });

  const removed = [
    decoded("QuoteAllowed", { allowed: false }, 10),
    delayed("Venues", "MemberRemoved", { member: venue }, 11),
  ].reduce(reduceLaunchpadEvent, configured);
  assert.deepEqual(removed.config.quotes, {});
  assert.deepEqual(removed.config.venues, {});
  assert.deepEqual(createLaunchpadEventProjection().config.protocolAllocation, {
    memeBps: 250n,
    quoteBps: 150n,
  });
});

test("replays creator claims and signer changes", () => {
  const first = "09".repeat(32);
  const second = "0a".repeat(32);
  const admitted = [
    decoded(
      "CreatorCapsClaimed",
      { curve_fee_cap_id: "0x20", creator_metadata_cap_id: "0x21" },
      30,
    ),
    delayed(
      "ClaimSigners",
      "SetApplied",
      { change: { kind: "Admission", member: first }, delay_ms: 0n },
      31,
    ),
    delayed(
      "ClaimSigners",
      "SetScheduled",
      {
        change: { kind: "Admission", member: second },
        delay_ms: 172_800_000n,
        ready_at_ms: 172_800_000n,
      },
      32,
    ),
  ].reduce(reduceLaunchpadEvent, createLaunchpadEventProjection());

  // A pending admission does not sign until it is applied.
  assert.deepEqual(admitted.administration.creatorClaimSigners, {
    [first]: true,
  });
  assert.ok(admitted.administration.pendingPolicies[`ClaimSigners:${second}`]);
  const projection = [
    delayed(
      "ClaimSigners",
      "SetApplied",
      { change: { kind: "Admission", member: second }, delay_ms: 172_800_000n },
      33,
    ),
    delayed("ClaimSigners", "MemberRemoved", { member: first }, 34),
  ].reduce(reduceLaunchpadEvent, admitted);
  assert.deepEqual(
    projection.administration.creatorCapClaims[
      normalizedType("0xa::meme::MEME")
    ],
    {
      memeType: normalizedType("0xa::meme::MEME"),
      claimant: normalizeSuiObjectId("0xd"),
      curveFeeCapId: normalizeSuiObjectId("0x20"),
      creatorMetadataCapId: normalizeSuiObjectId("0x21"),
    },
  );
  assert.deepEqual(projection.administration.creatorClaimSigners, {
    [second]: true,
  });
  assert.equal(
    projection.administration.pendingPolicies[`ClaimSigners:${second}`],
    undefined,
  );
});

test("replays creator capability claims, reassignments, and metadata", () => {
  const created = [
    decoded(
      "LaunchTicketCreated",
      { ticket_id: "0xb", metadata_cap_id: "0x11" },
      0,
    ),
    decoded("LaunchCreated", { launch_id: "0xc", ticket_id: "0xb" }, 1),
  ].reduce(reduceLaunchpadEvent, createLaunchpadEventProjection());
  const launchId = normalizeSuiObjectId("0xc");
  assert.equal(created.launches[launchId]?.curveFeeCapId, null);
  assert.equal(created.launches[launchId]?.creatorMetadataCapId, null);
  assert.equal(created.launches[launchId]?.memeMetadata, null);

  const claimed = reduceLaunchpadEvent(
    created,
    decoded(
      "CreatorCapsClaimed",
      { curve_fee_cap_id: "0x20", creator_metadata_cap_id: "0x21" },
      2,
    ),
  );
  assert.equal(
    claimed.launches[launchId]?.curveFeeCapId,
    normalizeSuiObjectId("0x20"),
  );
  assert.equal(
    claimed.launches[launchId]?.creatorMetadataCapId,
    normalizeSuiObjectId("0x21"),
  );

  const projection = [
    decoded(
      "CurveFeeCapReassigned",
      {
        launch_id: "0xc",
        curve_fee_cap_id: "0x30",
        recipient: "0xe",
      },
      3,
    ),
    decoded(
      "CreatorMetadataCapReassigned",
      {
        launch_id: "0xc",
        creator_metadata_cap_id: "0x31",
        recipient: "0xe",
      },
      4,
    ),
    decoded(
      "MemeMetadataUpdated",
      {
        launch_id: "0xc",
        name: "Dog Coin",
        description: "Good dog",
        icon_url: "https://example.com/dog.png",
      },
      5,
    ),
  ].reduce(reduceLaunchpadEvent, claimed);
  const launch = projection.launches[launchId];

  assert.equal(launch?.curveFeeCapId, normalizeSuiObjectId("0x30"));
  assert.equal(launch?.creatorMetadataCapId, normalizeSuiObjectId("0x31"));
  assert.equal(launch?.metadataCapId, normalizeSuiObjectId("0x11"));
  assert.equal(
    projection.tickets[normalizeSuiObjectId("0xb")]?.metadataCapId,
    normalizeSuiObjectId("0x11"),
  );
  assert.deepEqual(launch?.memeMetadata, {
    name: "Dog Coin",
    description: "Good dog",
    iconUrl: "https://example.com/dog.png",
  });
});

test("authenticates events by type, not by the transaction's called package", () => {
  const valid = suiEvent("Migrated", {}, 0);
  assert.throws(
    // @ts-expect-error The transport payload is intentionally malformed.
    () => decodeLaunchpadEvent({ ...valid, checkpoint: null }, packages),
    /checkpoint metadata/,
  );
  // A venue's `migrate` in the same PTB may carry `Migrated`.
  assert.equal(
    decodeLaunchpadEvent(
      { ...valid, packageId: "0x999", module: "cetus" },
      packages,
    ).kind,
    "Migrated",
  );
  for (const eventType of [
    `0x999::events::Migrated<${MEME}, ${QUOTE}>`,
    `0x122::launch::Migrated<${MEME}, ${QUOTE}>`,
    `0x122::events::Migrated<${MEME}>`,
    `0x122::events::QuoteAllowed<${MEME}, ${QUOTE}>`,
    "0x122::events::MemeDecimalsAllowed<0x2::sui::SUI>",
    `0x122::events::ProtocolFeesClaimed<${MEME}, ${QUOTE}>`,
  ]) {
    assert.throws(
      () => decodeLaunchpadEvent({ ...valid, eventType }, packages),
      /unexpected launchpad event type/,
      eventType,
    );
  }
  const quote = decoded("QuoteAllowed", {}, 1);
  assert.deepEqual(
    [quote.memeType, quote.quoteType],
    [null, normalizeStructTag(QUOTE)],
  );
  const ticket = decoded("LaunchTicketCreated", {}, 2);
  assert.deepEqual(
    [ticket.memeType, ticket.quoteType],
    [normalizeStructTag(MEME), null],
  );
});

test("replays the Move-printed launch events into the Move-printed launch", () => {
  const fixture = normalizeSuiObjectId(FIXTURE_PACKAGE_ID);
  const meme = `${fixture}::sdk_fixture_tests::SDK_FIXTURE_TESTS`;
  const quote = `${fixture}::sdk_fixture_tests::TEST_QUOTE`;
  const launcher = normalizeSuiObjectId("0xb1a57");
  const alice = normalizeSuiObjectId("0xa11ce");
  const printed: [LaunchpadEventKind, LaunchpadFixture, string][] = [
    ["LaunchTicketCreated", "launchTicketCreated", launcher],
    ["LaunchCreated", "launchCreated", launcher],
    ["OpeningRoundJoined", "openingRoundJoinedCreator", launcher],
    ["LaunchShared", "launchShared", launcher],
    ["OpeningRoundJoined", "openingRoundJoinedAlice", alice],
    ["Bought", "boughtSettlement", alice],
    ["OpeningRoundSettled", "openingRoundSettled", alice],
    ["OpeningRoundDelivered", "openingRoundDelivered", alice],
    ["Sold", "sold", alice],
    ["Bought", "boughtGraduation", alice],
    ["MigrationAllocationPaid", "migrationAllocationPaid", alice],
    ["ProtocolFeesAccrued", "protocolFeesAccrued", alice],
    ["Migrated", "migrated", alice],
  ];
  const typeArguments = (kind: LaunchpadEventKind) =>
    kind === "LaunchTicketCreated" ? `<${meme}>` : `<${meme}, ${quote}>`;
  const events = printed.map(([kind, name, sender], eventIndex) =>
    decodeLaunchpadEvent(
      {
        packageId: fixture,
        module: "launch",
        sender,
        eventType: `${fixture}::events::${kind}${typeArguments(kind)}`,
        bcs: launchpadFixture(name),
        json: null,
        checkpoint: "9",
        transactionDigest: `fixture-${eventIndex}`,
        eventIndex,
      },
      { originalPackageId: FIXTURE_PACKAGE_ID },
    ),
  );
  const launchId = `0x${LAUNCHPAD_FIXTURE_HEX.launchId}`;
  const decode = (name: LaunchpadFixture) =>
    decodeLaunchObject({
      objectId: launchId,
      initialSharedVersion: "7",
      mutable: true,
      type: `${fixture}::launch::Launch<${meme}, ${quote}>`,
      content: launchpadFixture(name),
    });
  const ready = events
    .slice(0, 10)
    .reduce(reduceLaunchpadEvent, createLaunchpadEventProjection()).launches[
    launchId
  ];
  const readyState = decode("launchMigrationReady");
  assert.ok(ready);
  assert.equal(ready.lifecycle, readyState.lifecycle);
  assert.equal(ready.memeReserve, readyState.memeReserve);
  assert.equal(ready.realQuoteReserve, readyState.realQuoteReserve);
  assert.equal(ready.pendingBurn, readyState.pendingBurn);
  assert.equal(ready.openingRoundBids, readyState.openingRoundBids);
  assert.equal(ready.openingRoundMeme, readyState.openingRoundMeme);
  assert.deepEqual(ready.openingRoundBidders, { [launcher]: 1_000_000_000n });
  assert.equal(ready.protocolMemeFees, readyState.protocolFees.meme);
  assert.equal(ready.protocolQuoteFees, readyState.protocolFees.quote);
  assert.equal(ready.protocolSuiFees, readyState.protocolFees.sui);
  assert.equal(ready.creatorMemeFees, readyState.creatorMemeFees);
  assert.equal(ready.creatorQuoteFees, readyState.creatorQuoteFees);
  assert.equal(ready.venue, readyState.venue);
  assert.deepEqual(ready.lpFeeSplit, readyState.lpFeeSplit);
  assert.deepEqual(ready.allocationPlan, readyState.allocationPlan);

  const migrated = events.reduce(
    reduceLaunchpadEvent,
    createLaunchpadEventProjection(),
  ).launches[launchId];
  const migratedState = decode("launchMigrated");
  assert.ok(migrated);
  assert.equal(migrated.lifecycle, "Migrated");
  assert.equal(migrated.protocolMemeFees, migratedState.protocolFees.meme);
  assert.equal(migrated.protocolQuoteFees, migratedState.protocolFees.quote);
  assert.deepEqual(migrated.allocationPayments, [
    {
      destination: normalizeSuiObjectId("0xfeed"),
      meme: 25_000_000_000_000_000n,
      quote: 308_641_972_531n,
      memeVestingId:
        "0xb3deee5877043bf9f9459d507b4f52ba5b7435816330df775190812c7a9ea457",
      quoteVestingId:
        "0x5b305d274d4e05f77a456f16932537b10060cad28be71e5ad4b20269221c9465",
    },
  ]);
  const paid = decodeProtocolFeesPaid(
    {
      packageId: fixture,
      module: "launch",
      sender: alice,
      eventType: `0x173a::blast_core_events::ProtocolFeesPaid<${meme}, ${quote}>`,
      bcs: launchpadFixture("protocolFeesPaid"),
      json: null,
      checkpoint: "9",
      transactionDigest: "fixture-paid",
      eventIndex: 0,
    },
    { originalPackageId: "0x173a" },
  );
  const claimed = reduceLaunchpadEvent(
    events.reduce(reduceLaunchpadEvent, createLaunchpadEventProjection()),
    paid,
  ).launches[launchId];
  assert.deepEqual(
    [
      claimed?.protocolMemeFees,
      claimed?.protocolQuoteFees,
      claimed?.protocolSuiFees,
    ],
    [0n, 0n, 0n],
  );
});

test("uses transaction digest and event index as the stable replay identity", () => {
  const first = decodeLaunchpadEvent(
    suiEvent("LaunchCreated", {}, 0),
    packages,
  );
  const correctedCheckpoint = decodeLaunchpadEvent(
    { ...suiEvent("LaunchCreated", {}, 0), checkpoint: "10" },
    packages,
  );
  const projection = reduceLaunchpadEvent(
    reduceLaunchpadEvent(
      createLaunchpadEventProjection(),
      decoded("LaunchTicketCreated", {}, 1),
    ),
    first,
  );

  assert.equal(
    reduceLaunchpadEvent(projection, correctedCheckpoint),
    projection,
  );
});

/** A `blast_admin::delayed` event under a launchpad key, owned by `0xc0`. */
function delayed(
  name: keyof typeof launchpadDelayedKeys,
  kind: DelayedEventKind,
  payload: Record<string, unknown>,
  eventIndex: number,
) {
  const original = normalizeSuiObjectId(packages.originalPackageId);
  const spec = launchpadDelayedKeys[name];
  const valueType = spec.valueType
    .replaceAll("{package}", original)
    .replaceAll("{core}", normalizeSuiObjectId(CORE));
  return decodeLaunchpadDelayedEvent(
    {
      packageId: "0x123",
      module: "launch_config",
      sender: "0xd",
      eventType: `0xad::${delayedEventModule(kind)}::${kind}<${original}::${spec.key}, ${valueType}>`,
      bcs: delayedEventBcs(kind, spec)
        .serialize({ parent: "0xc0", key: null, ...payload } as never)
        .toBytes(),
      json: null,
      checkpoint: "9",
      transactionDigest: `transaction-${eventIndex}`,
      eventIndex,
    },
    { ...packages, adminPackageId: "0xad", coreOriginalPackageId: CORE },
  );
}

/** A core `ProtocolFeesPaid<MEME, SUI>` paid from the launch's ledger. */
function protocolFeesPaid(
  overrides: Record<string, unknown>,
  eventIndex: number,
) {
  return decodeProtocolFeesPaid(
    {
      packageId: "0x123",
      module: "launch",
      sender: "0xd",
      eventType: `${CORE}::blast_core_events::ProtocolFeesPaid<${MEME}, ${QUOTE}>`,
      bcs: protocolFeesPaidBcs
        .serialize({
          package_witness: "0x122::blast_fun::PackageWitness",
          origin: "0xc",
          treasury: "0x7ea5",
          meme_amount: 0n,
          quote_amount: 0n,
          sui_amount: 0n,
          partner_id: "0x9a",
          partner_meme_amount: 0n,
          partner_quote_amount: 0n,
          partner_sui_amount: 0n,
          ...overrides,
        } as never)
        .toBytes(),
      json: null,
      checkpoint: "9",
      transactionDigest: `transaction-${eventIndex}`,
      eventIndex,
    },
    { originalPackageId: CORE },
  );
}

function decoded(
  kind: LaunchpadEventKind,
  overrides: Record<string, unknown>,
  eventIndex: number,
) {
  return decodeLaunchpadEvent(suiEvent(kind, overrides, eventIndex), packages);
}

function readFrozenLaunchpadEventSpecs(): Record<
  string,
  Record<string, string>
> {
  // The frozen production ABI: every struct in `events` is an event.
  const artifact = JSON.parse(
    readFileSync(
      new URL("../abi/production-launchpad-v1.json", import.meta.url),
      "utf8",
    ),
  ) as {
    packages: {
      launchpad: {
        modules: {
          events: {
            events: Array<{
              name: string;
              fields: Array<{ name: string; type: unknown }>;
            }>;
          };
        };
      };
    };
  };
  return Object.fromEntries(
    artifact.packages.launchpad.modules.events.events.map((event) => [
      event.name,
      Object.fromEntries(
        event.fields.map((field) => [field.name, abiDescriptor(field.type)]),
      ),
    ]),
  );
}

function abiDescriptor(type: unknown): string {
  if (
    type === "u64" ||
    type === "u128" ||
    type === "u32" ||
    type === "u8" ||
    type === "bool" ||
    type === "address"
  ) {
    return type;
  }
  if (!isRecord(type)) throw new TypeError("unsupported ABI event field");
  if (type.vector === "u8") return "bytes";
  const datatype = type.Datatype;
  if (!isRecord(datatype))
    throw new TypeError("unsupported ABI datatype field");
  if (datatype.name === "ID") return "id";
  if (datatype.name === "TypeName") return "typeName";
  if (datatype.name === "String") return "string";
  if (datatype.name === "AllocationPlan") return "allocationPlan";
  if (datatype.name === "FeeSplit") return "feeSplit";
  if (datatype.name === "CreatorRecipient") return "creatorRecipient";
  if (
    datatype.name === "Option" &&
    Array.isArray(datatype.type_arguments) &&
    abiDescriptor(
      (datatype.type_arguments[0] as { argument?: unknown })?.argument,
    ) === "id"
  ) {
    return "optionId";
  }
  throw new TypeError("unsupported ABI event datatype");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function suiEvent(
  kind: LaunchpadEventKind,
  overrides: Record<string, unknown>,
  eventIndex: number,
): SuiClientTypes.EventEntry {
  const original = normalizeSuiObjectId(packages.originalPackageId);
  const typeArguments =
    kind === "MemeDecimalsAllowed"
      ? ""
      : kind === "QuoteAllowed"
        ? `<${QUOTE}>`
        : kind === "LaunchTicketCreated"
          ? `<${MEME}>`
          : `<${MEME}, ${QUOTE}>`;
  return {
    packageId: "0x123",
    module: "launch",
    sender: "0xd",
    eventType: `${original}::events::${kind}${typeArguments}`,
    bcs: encodePayload(kind, overrides),
    json: null,
    checkpoint: "9",
    transactionDigest: `transaction-${eventIndex}`,
    eventIndex,
  };
}

function encodePayload(
  kind: LaunchpadEventKind,
  overrides: Record<string, unknown>,
): Uint8Array {
  const spec = launchpadEventSpecs[kind];
  const payload = Object.fromEntries(
    Object.entries(spec).map(([field, descriptor]) => [
      field,
      Object.hasOwn(overrides, field)
        ? overrides[field]
        : sampleValue(descriptor),
    ]),
  );
  const schema = launchpadEventBcs[kind] as unknown as BcsType<
    unknown,
    Record<string, unknown>
  >;
  return schema.serialize(payload).toBytes();
}

function sampleValue(descriptor: string): unknown {
  switch (descriptor) {
    case "id":
      return "0xc";
    case "typeName":
      return "0xa::meme::MEME";
    case "address":
      return "0xd";
    case "u64":
      return 1n;
    case "u8":
    case "u32":
      return 1;
    case "u128":
      return 1n;
    case "creatorRecipient":
      return { kind: "address", address: "0xe" };
    case "allocationPlan":
      return samplePlan;
    case "feeSplit":
      return sampleSplit;
    case "bool":
      return false;
    case "optionId":
      return null;
    case "bytes":
      return new Uint8Array([1]);
    case "string":
      return "meme";
    default:
      throw new TypeError(`unknown event field descriptor: ${descriptor}`);
  }
}

function orderedForReplay(kinds: LaunchpadEventKind[]): LaunchpadEventKind[] {
  const lifecycle: LaunchpadEventKind[] = [
    "LaunchTicketCreated",
    "LaunchCreated",
    "OpeningRoundJoined",
    "LaunchShared",
    "Bought",
    "OpeningRoundSettled",
    "OpeningRoundDelivered",
    "Sold",
    "CreatorFeesClaimed",
    "MigrationAllocationPaid",
    "ProtocolFeesAccrued",
    "Migrated",
  ];
  return [...lifecycle, ...kinds.filter((kind) => !lifecycle.includes(kind))];
}

function normalizedType(type: string): string {
  return type.replace(
    /^0x([0-9a-f]+)::/,
    (_match, address: string) => `0x${address.padStart(64, "0")}::`,
  );
}
