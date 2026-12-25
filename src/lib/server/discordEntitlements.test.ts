import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeReconcileTargets,
  reconcileAllDiscordEntitlements,
  reconcileDiscordEntitlementsForUser,
  type DiscordEntitlement,
  type ReconcileDb,
  type SkuGrant,
  type SubscriptionRow,
} from "./discordEntitlements.server";

// Fixture tests for audit decision 17. No real player data: the
// Discord answer and the database are both fakes that record writes.

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const SKU_MAP: Record<string, SkuGrant> = {
  "sku-monthly": { kind: "bplus", plan: "monthly" },
  "sku-lifetime": { kind: "bplus", plan: "lifetime" },
};

function fakeDb(rows: SubscriptionRow[] = []) {
  const state = {
    rows: rows.map((r) => ({ ...r })),
    cancelled: [] as string[],
    inserted: [] as Array<Record<string, unknown>>,
    updated: [] as Array<{ id: string; patch: Record<string, unknown> }>,
  };
  const db: ReconcileDb = {
    async cancelDiscordPlan(userId, plan, _nowIso, discordId) {
      state.cancelled.push(`${userId}:${plan}`);
      for (const r of state.rows) {
        if (
          r.user_id === userId &&
          r.source === "discord" &&
          r.status === "active" &&
          (!discordId || r.discord_user_id === discordId)
        ) {
          r.status = "cancelled";
        }
      }
    },
    async findRevokedEntitlement(entitlementRef) {
      return state.rows
        .filter((r) => r.price_id === entitlementRef && r.revoked_at)
        .map((r) => ({ revoked_at: r.revoked_at ?? null }));
    },
    async findHolders(entitlementRef, excludeUserId) {
      return state.rows
        .filter(
          (r) =>
            r.source === "discord" &&
            r.status === "active" &&
            r.price_id === entitlementRef &&
            r.user_id !== excludeUserId,
        )
        .map((r) => ({ id: r.id, user_id: r.user_id ?? "" }));
    },
    async listUserPlanRows(userId) {
      return state.rows.filter((r) => r.user_id === userId);
    },
    async updateSubscription(id, patch) {
      state.updated.push({ id, patch });
      const row = state.rows.find((r) => r.id === id);
      if (row) Object.assign(row, patch);
      return true;
    },
    async insertSubscription(row) {
      state.inserted.push(row);
      state.rows.push({
        id: `row-${state.rows.length + 1}`,
        user_id: String(row.user_id),
        status: String(row.status),
        source: String(row.source),
        current_period_end: (row.current_period_end as string) ?? null,
        cancelled_at: null,
        updated_at: null,
        price_id: (row.price_id as string) ?? null,
        discord_user_id: (row.discord_user_id as string) ?? null,
      });
      return true;
    },
    async listTargets() {
      return [{ userId: "user-1", discordId: "123456789" }];
    },
  };
  return { db, state };
}

function ent(partial: Partial<DiscordEntitlement>): DiscordEntitlement {
  return {
    id: "ent-1",
    sku_id: "sku-monthly",
    starts_at: "2026-12-01T00:00:00.000Z",
    ends_at: null,
    ...partial,
  };
}

test("live monthly entitlement grants once, rerun grants nothing twice", async () => {
  const { db, state } = fakeDb();
  const args = {
    userId: "user-1",
    discordId: "123456789",
    entitlements: [ent({})],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  };
  const first = await reconcileDiscordEntitlementsForUser(args);
  assert.deepEqual(first.granted, ["bplus:monthly"]);
  assert.equal(state.inserted.length, 1);
  assert.equal(state.inserted[0].discord_user_id, "123456789");
  assert.equal(state.inserted[0].price_id, "discord_ent:ent-1");
  // Capped period end, 35 days out, never permanent.
  assert.equal(
    state.inserted[0].current_period_end,
    new Date(NOW + 35 * 24 * 60 * 60 * 1000).toISOString(),
  );
  const second = await reconcileDiscordEntitlementsForUser(args);
  assert.deepEqual(second.granted, ["bplus:monthly"]);
  assert.equal(state.inserted.length, 1);
});

test("deleted entitlement cancels the discord row for a player who never syncs", async () => {
  const { db, state } = fakeDb([
    {
      id: "row-1",
      user_id: "user-1",
      status: "active",
      source: "discord",
      current_period_end: "2027-01-01T00:00:00.000Z",
      cancelled_at: null,
      updated_at: null,
      price_id: "discord_ent:ent-1",
      discord_user_id: "123456789",
    },
  ]);
  const result = await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: [ent({ deleted: true })],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.deepEqual(result.cancelledPlans, ["monthly"]);
  assert.equal(state.rows[0].status, "cancelled");
});

test("absence alone never cancels", async () => {
  const { db, state } = fakeDb([
    {
      id: "row-1",
      user_id: "user-1",
      status: "active",
      source: "discord",
      current_period_end: "2027-01-01T00:00:00.000Z",
      cancelled_at: null,
      updated_at: null,
      price_id: "discord_ent:ent-1",
      discord_user_id: "123456789",
    },
  ]);
  const result = await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: [],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.deepEqual(result.cancelledPlans, []);
  assert.equal(state.rows[0].status, "active");
});

test("failed Discord lookup skips with no writes", async () => {
  const { db, state } = fakeDb();
  const result = await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: null,
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.equal(result.skipped, true);
  assert.equal(state.inserted.length, 0);
  assert.equal(state.cancelled.length, 0);
});

test("lifetime entitlement honours ends_at", async () => {
  const { db, state } = fakeDb();
  await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: [
      ent({
        id: "ent-2",
        sku_id: "sku-lifetime",
        ends_at: "2027-06-01T00:00:00.000Z",
      }),
    ],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.equal(state.inserted[0].plan, "lifetime");
  assert.equal(state.inserted[0].current_period_end, "2027-06-01T00:00:00.000Z");
});

test("entitlement held by another account does not grant", async () => {
  const { db, state } = fakeDb([
    {
      id: "row-9",
      user_id: "user-2",
      status: "active",
      source: "discord",
      current_period_end: null,
      cancelled_at: null,
      updated_at: null,
      price_id: "discord_ent:ent-1",
      discord_user_id: "987654321",
    },
  ]);
  const result = await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: [ent({})],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.deepEqual(result.heldByOther, ["monthly"]);
  assert.equal(state.inserted.length, 0);
});

test("periodic job summary counts checked, granted, skipped", async () => {
  const { db } = fakeDb();
  const summary = await reconcileAllDiscordEntitlements({
    db,
    skuMap: SKU_MAP,
    configured: true,
    fetchEntitlements: async () => [ent({})],
  });
  assert.equal(summary.configured, true);
  assert.equal(summary.checked, 1);
  assert.equal(summary.granted, 1);
  assert.equal(summary.skipped, 0);

  const unconfigured = await reconcileAllDiscordEntitlements({
    db,
    skuMap: {},
    configured: false,
    fetchEntitlements: async () => [ent({})],
  });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.checked, 0);
});

test("relinked account keeps the old stamped discord id as a target (#34)", () => {
  const targets = mergeReconcileTargets(
    [{ userId: "user-1", discordId: "222222222" }],
    [{ userId: "user-1", discordId: "111111111" }],
  );
  assert.deepEqual(
    targets.map((t) => `${t.userId}:${t.discordId}:${t.viaLink}`),
    ["user-1:111111111:false", "user-1:222222222:true"],
  );
});

test("dead entitlement on old discord id does not cancel new-id grant (#34)", async () => {
  const { db, state } = fakeDb([
    {
      id: "row-1",
      user_id: "user-1",
      status: "active",
      source: "discord",
      current_period_end: null,
      cancelled_at: null,
      updated_at: null,
      price_id: "discord_ent:ent-new",
      discord_user_id: "222222222",
    },
  ]);
  await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "111111111",
    entitlements: [ent({ id: "ent-old", sku_id: "sku-lifetime", deleted: true })],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.equal(state.rows[0].status, "active");
});

test("admin-revoked entitlement does not re-grant on an alt account (#35)", async () => {
  const { db, state } = fakeDb([
    {
      id: "row-9",
      user_id: "user-2",
      status: "cancelled",
      source: "discord",
      current_period_end: null,
      cancelled_at: "2026-12-10T00:00:00.000Z",
      updated_at: null,
      price_id: "discord_ent:ent-1",
      discord_user_id: "123456789",
      revoked_at: "2026-12-10T00:00:00.000Z",
    },
  ]);
  const result = await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: [ent({})],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.equal(state.inserted.length, 0);
  assert.deepEqual(result.granted, []);
});

test("binding that moved during the fetch grants nothing (#37)", async () => {
  const { db, state } = fakeDb();
  const result = await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: [ent({})],
    skuMap: SKU_MAP,
    db,
    now: NOW,
    verifyBinding: async () => false,
  });
  assert.equal(result.skipped, true);
  assert.equal(state.inserted.length, 0);
});

test("insert conflict from a concurrent sync reports held-by-other (#166)", async () => {
  const { db, state } = fakeDb();
  const realInsert = db.insertSubscription;
  let first = true;
  db.insertSubscription = async (row) => {
    if (first) {
      first = false;
      state.rows.push({
        id: "row-winner",
        user_id: "user-2",
        status: "active",
        source: "discord",
        current_period_end: null,
        cancelled_at: null,
        updated_at: null,
        price_id: "discord_ent:ent-1",
        discord_user_id: "123456789",
      });
      return false;
    }
    return realInsert(row);
  };
  const result = await reconcileDiscordEntitlementsForUser({
    userId: "user-1",
    discordId: "123456789",
    entitlements: [ent({})],
    skuMap: SKU_MAP,
    db,
    now: NOW,
  });
  assert.deepEqual(result.heldByOther, ["monthly"]);
  assert.equal(state.inserted.length, 0);
});
