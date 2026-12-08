import { order_actions, orders, users } from "@api/drizzle/schema";
import { DB } from "@api/src/lib/db";
import { CacheControlService } from "@api/src/modules/cache/service";
import { noorFetch } from "@api/src/utils/noor";
import { shouldReturnToMissed } from "@api/src/utils/noor-webhook";
import processNoorCallback from "@queue/processors/noor_callback";
import processYandexCallback from "@queue/processors/yandex_callback";
import dayjs from "dayjs";
import { and, eq, gte, isNotNull, isNull, ne, notInArray } from "drizzle-orm";
import Redis from "ioredis";

// Same phone as in queue/processors/noor_callback.ts and check_and_send_noor.ts.
const NOOR_COURIER_PHONE = "+998900000001";
// Processors only look back this far (see `created_at >= now - 2 days` in the callbacks).
const LOOKBACK_DAYS = 2;
const NOOR_FETCH_TIMEOUT_MS = 8000;
// A Noor cancel stage sends the order back to "Новый". Give an external cancel
// (`cancel-order` from the order source) one poll cycle to land first: act only
// when the stage is seen twice. The marker outlives one cycle with slack for a slow one.
const NOOR_CANCEL_CONFIRM_TTL_SEC = 180;
// Same phone as in queue/processors/yandex_callback.ts and check_and_send_yandex.ts.
const YANDEX_COURIER_PHONE = "+998908251218";
const YANDEX_FETCH_TIMEOUT_MS = 10000;
// order_number is not unique across organizations; the claim must at least be
// created after the order, so only look a little before order.created_at.
const YANDEX_SEARCH_MARGIN_MINUTES = 10;
// Claim statuses that cannot come back to life. `performer_not_found` is not
// here: Yandex can still find a performer for it.
const YANDEX_DEAD_STATUSES = new Set([
    "cancelled", "cancelled_by_taxi", "cancelled_with_payment", "cancelled_with_items_on_hands",
    "failed", "estimating_failed",
]);

// A vendor status the callback has already handled for this order is not sent through the
// callback again: it would log and call the vendor every minute until the order closes
// (for example a claim cancelled outside Arryt that is deliberately left as is).
const HANDLED_TTL_SECONDS = 6 * 60 * 60;

async function alreadyHandled(redis: Redis, key: string, status: string): Promise<boolean> {
    return (await redis.get(key)) === status;
}

async function markHandled(redis: Redis, key: string, status: string) {
    await redis.set(key, status, "EX", HANDLED_TTL_SECONDS);
}

type YandexSearch = { claims: any[] } | { error: "rate_limited" | "failed" };

/**
 * Every Yandex claim created for this order, found by the `external_order_id` of
 * its destination point (= order_number). Claims of other orders that share the
 * number are filtered out by the route point check, and by `created_from`.
 */
export async function searchYandexClaims(order: { order_number: string; created_at: string }): Promise<YandexSearch> {
    try {
        const res = await fetch("https://b2b.taxi.yandex.net/b2b/cargo/integration/v2/claims/search", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Accept-Language": "ru",
                Authorization: `Bearer ${process.env.YANDEX_DELIVERY_TOKEN}`,
            },
            body: JSON.stringify({
                limit: 50,
                external_order_id: order.order_number,
                created_from: dayjs(order.created_at).subtract(YANDEX_SEARCH_MARGIN_MINUTES, "minute").toISOString(),
            }),
            signal: AbortSignal.timeout(YANDEX_FETCH_TIMEOUT_MS),
        });
        if (res.status === 429) {
            return { error: "rate_limited" };
        }
        if (!res.ok) {
            console.error(`[YandexPoll] order_number=${order.order_number}: claims/search HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
            return { error: "failed" };
        }
        const json: any = await res.json();
        return {
            claims: (json.claims ?? []).filter((c: any) =>
                c.route_points?.some((p: any) => p.external_order_id === order.order_number)),
        };
    } catch (e) {
        console.error(`[YandexPoll] order_number=${order.order_number}: claims/search failed`, e);
        return { error: "failed" };
    }
}

/** The newest claim that can still be fulfilled, other than `exceptId`. */
export function newestLiveClaim(claims: any[], exceptId?: string | null) {
    return claims
        .filter((c) => c.id !== exceptId && !YANDEX_DEAD_STATUSES.has(c.status))
        .sort((a, b) => (b.created_ts ?? "").localeCompare(a.created_ts ?? ""))[0];
}

/** order_number is unique per organization only: never take a claim another order already holds. */
async function claimHeldByOtherOrder(db: DB, claimId: string, orderId: string) {
    return db.query.orders.findFirst({
        where: and(eq(orders.yandex_id, claimId), ne(orders.id, orderId)),
        columns: { id: true },
    });
}

/**
 * Noor cancelled the order outside Arryt, but operators may have a live Yandex
 * claim for the same order (a cabinet duplicate that the order was never bound
 * to). Returning the order to "Новый" would then dispatch a second courier, so
 * move the order to that claim instead.
 *
 * "switched": order now belongs to the Yandex claim. "retry": Yandex could not be
 * asked, so do not return the order to missed yet. "none": no live claim.
 */
async function switchToLiveYandexClaim(
    db: DB, redis: Redis, cacheControl: CacheControlService,
    order: { id: string; order_number: string; noor_id: string | null; terminal_id: string; created_at: string },
    stage: string, noorCourierId: string, yandexCourierId: string,
): Promise<"switched" | "retry" | "none"> {
    const found = await searchYandexClaims(order);
    if ("error" in found) {
        console.error(`[NoorPoll] order_number=${order.order_number}: Yandex lookup ${found.error}, not returning to missed yet`);
        return "retry";
    }
    const claim = newestLiveClaim(found.claims);
    if (!claim) {
        return "none";
    }
    const heldByOther = await claimHeldByOtherOrder(db, claim.id, order.id);
    if (heldByOther) {
        console.error(`[NoorPoll] order_number=${order.order_number}: Yandex claim ${claim.id} already belongs to order ${heldByOther.id}, ignoring it`);
        return "none";
    }

    const moved = await db.update(orders).set({
        yandex_id: claim.id,
        courier_id: yandexCourierId,
        noor_id: null,
    }).where(and(
        eq(orders.id, order.id),
        eq(orders.noor_id, order.noor_id!),
        eq(orders.courier_id, noorCourierId),
        gte(orders.created_at, dayjs().subtract(LOOKBACK_DAYS, "day").toISOString()),
    )).returning({ id: orders.id });
    if (!moved.length) {
        return "retry";
    }

    console.log(`[NoorPoll] order_number=${order.order_number}: Noor ${order.noor_id} cancelled (stage ${stage}), order moved to live Yandex claim ${claim.id} (${claim.status})`);
    await db.insert(order_actions).values({
        terminal_id: order.terminal_id,
        order_id: order.id,
        order_created_at: order.created_at,
        action: "SET_YANDEX_CLAIM",
        action_text: `Noor Доставка отменена (стадия ${stage}). Заказ привязан к активной заявке Яндекса ${claim.id}`,
        duration: 0,
    });
    await redis.del(`noor_poll_cancel_seen:${order.noor_id}`);

    try {
        const result: any = await processYandexCallback(redis, db, cacheControl, { claim_id: claim.id, status: claim.status });
        if (result?.success !== false) {
            await markHandled(redis, `yandex_poll_handled:${claim.id}`, claim.status);
        }
    } catch (e) {
        console.error(`[NoorPoll] processYandexCallback failed for order_number=${order.order_number}`, e);
    }
    return "switched";
}

/**
 * Noor webhooks do not always reach us, so pull the status of every active Noor
 * order and run it through the same processor the webhook uses. The
 * `GET /orders/:id` response has the same fields the webhook body has
 * (`id`, `stage`, `courier`).
 */
export async function pollNoorOrders(db: DB, redis: Redis, cacheControl: CacheControlService) {
    const noorCourier = await db.query.users.findFirst({
        where: eq(users.phone, NOOR_COURIER_PHONE),
        columns: { id: true },
    });
    if (!noorCourier) {
        console.log("[NoorPoll] SKIP: Noor courier user not found");
        return;
    }

    const yandexCourier = await db.query.users.findFirst({
        where: eq(users.phone, YANDEX_COURIER_PHONE),
        columns: { id: true },
    });

    const orderStatuses = await cacheControl.getOrderStatuses();
    const closedStatusIds = orderStatuses.filter((s) => s.finish || s.cancel).map((s) => s.id);

    const activeOrders = await db.select({
        id: orders.id,
        order_number: orders.order_number,
        noor_id: orders.noor_id,
        order_status_id: orders.order_status_id,
        organization_id: orders.organization_id,
        terminal_id: orders.terminal_id,
        created_at: orders.created_at,
    })
        .from(orders)
        .where(and(
            isNotNull(orders.noor_id),
            isNull(orders.finished_date),
            eq(orders.courier_id, noorCourier.id),
            gte(orders.created_at, dayjs().subtract(LOOKBACK_DAYS, "day").toISOString()),
            closedStatusIds.length ? notInArray(orders.order_status_id, closedStatusIds) : undefined,
        ));

    if (!activeOrders.length) {
        return;
    }
    console.log(`[NoorPoll] polling ${activeOrders.length} active order(s)`);

    for (const order of activeOrders) {
        const res = await noorFetch(`https://back.noor.uz/api/v1/orders/${order.noor_id}`, {
            method: "GET",
            headers: {
                "Accept-Language": "ru",
                "X-Auth": process.env.NOOR_DELIVERY_TOKEN!,
            },
        }, { label: "NoorPoll", maxAttempts: 1, timeoutMs: NOOR_FETCH_TIMEOUT_MS });

        // Network failure means the Noor path (VPN) is down: stop instead of
        // waiting out a timeout for every remaining order.
        if (!res.ok) {
            console.error(`[NoorPoll] ABORT cycle: Noor unreachable (${res.error})`);
            return;
        }
        if (res.status >= 400) {
            console.error(`[NoorPoll] order_number=${order.order_number} noor_id=${order.noor_id}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
            continue;
        }

        let noorOrder: any;
        try {
            noorOrder = JSON.parse(res.text);
        } catch {
            console.error(`[NoorPoll] order_number=${order.order_number}: bad JSON ${res.text.slice(0, 200)}`);
            continue;
        }
        if (noorOrder?.id == null || noorOrder.stage == null) {
            console.error(`[NoorPoll] order_number=${order.order_number}: no id/stage in response`);
            continue;
        }

        // The processor logs the whole payload on every call; skip it when the
        // stage maps to the status the order already has.
        const stage = noorOrder.stage.toString();
        const mappedStatus = orderStatuses.find((s) =>
            s.organization_id === order.organization_id &&
            s.noor_delivery_statuses?.split(",").map((x: string) => x.trim()).includes(stage));
        if (mappedStatus?.id === order.order_status_id) {
            continue;
        }

        const handledKey = `noor_poll_handled:${order.noor_id}`;
        if (await alreadyHandled(redis, handledKey, stage)) {
            continue;
        }

        // Our own cancel sets this flag; the processor handles it without a status
        // change, so only a flag-less cancel stage needs confirming.
        if (shouldReturnToMissed(stage) && !(await redis.exists(`noor_operator_cancel:${order.noor_id}`))) {
            const firstSighting = await redis.set(`noor_poll_cancel_seen:${order.noor_id}`, "1", "EX", NOOR_CANCEL_CONFIRM_TTL_SEC, "NX");
            if (firstSighting) {
                console.log(`[NoorPoll] order_number=${order.order_number} noor_id=${order.noor_id}: stage ${stage} seen first time, waiting for next poll before returning to missed`);
                continue;
            }
            if (yandexCourier) {
                let outcome: "switched" | "retry" | "none";
                try {
                    outcome = await switchToLiveYandexClaim(db, redis, cacheControl, order, stage, noorCourier.id, yandexCourier.id);
                } catch (e) {
                    console.error(`[NoorPoll] switch to Yandex claim failed for order_number=${order.order_number}`, e);
                    outcome = "retry";
                }
                if (outcome !== "none") {
                    continue;
                }
            }
        }

        try {
            await processNoorCallback(redis, db, cacheControl, noorOrder);
            await markHandled(redis, handledKey, stage);
        } catch (e) {
            console.error(`[NoorPoll] processNoorCallback failed for order_number=${order.order_number}`, e);
        }
    }
}

/**
 * Yandex webhooks do not always reach us either. Beyond refreshing the status,
 * operators can cancel our claim in the Yandex cabinet and duplicate it; the
 * duplicate is a new claim with a new id but the same `external_order_id`
 * (= our order_number). Find it with `claims/search` and re-bind the order.
 * When there is no live replacement, keep the bound claim.
 */
export async function pollYandexOrders(db: DB, redis: Redis, cacheControl: CacheControlService) {
    const yandexCourier = await db.query.users.findFirst({
        where: eq(users.phone, YANDEX_COURIER_PHONE),
        columns: { id: true },
    });
    if (!yandexCourier) {
        console.log("[YandexPoll] SKIP: Yandex courier user not found");
        return;
    }

    const orderStatuses = await cacheControl.getOrderStatuses();
    const closedStatusIds = orderStatuses.filter((s) => s.finish || s.cancel).map((s) => s.id);

    const activeOrders = await db.select({
        id: orders.id,
        order_number: orders.order_number,
        yandex_id: orders.yandex_id,
        order_status_id: orders.order_status_id,
        organization_id: orders.organization_id,
        terminal_id: orders.terminal_id,
        created_at: orders.created_at,
    })
        .from(orders)
        .where(and(
            isNotNull(orders.yandex_id),
            isNull(orders.finished_date),
            eq(orders.courier_id, yandexCourier.id),
            gte(orders.created_at, dayjs().subtract(LOOKBACK_DAYS, "day").toISOString()),
            closedStatusIds.length ? notInArray(orders.order_status_id, closedStatusIds) : undefined,
        ));

    if (!activeOrders.length) {
        return;
    }
    console.log(`[YandexPoll] polling ${activeOrders.length} active order(s)`);

    for (const order of activeOrders) {
        const found = await searchYandexClaims(order);
        if ("error" in found) {
            if (found.error === "rate_limited") {
                console.error("[YandexPoll] ABORT cycle: claims/search rate limited (429)");
                return;
            }
            continue;
        }
        const claims = found.claims;

        const bound = claims.find((c) => c.id === order.yandex_id);
        let current = bound;
        let claimId = order.yandex_id!;

        if (!bound) {
            console.log(`[YandexPoll] order_number=${order.order_number}: bound claim ${order.yandex_id} is not in the search result, no re-bind`);
        } else if (YANDEX_DEAD_STATUSES.has(bound.status)) {
            const replacement = newestLiveClaim(claims, order.yandex_id);

            // Our own operator cancel (admin) also kills the bound claim; the
            // callback handles that flag, so do not re-bind in that case.
            const ownCancel = await redis.get(`yandex_operator_cancel:${order.yandex_id}`);

            const heldByOther = replacement ? await claimHeldByOtherOrder(db, replacement.id, order.id) : undefined;
            if (heldByOther) {
                console.error(`[YandexPoll] order_number=${order.order_number}: claim ${replacement.id} already belongs to order ${heldByOther.id}, no re-bind`);
            }

            if (replacement && !ownCancel && !heldByOther) {
                const rebound = await db.update(orders).set({
                    yandex_id: replacement.id,
                }).where(and(
                    eq(orders.id, order.id),
                    eq(orders.yandex_id, order.yandex_id!),
                    gte(orders.created_at, dayjs().subtract(LOOKBACK_DAYS, "day").toISOString()),
                )).returning({ id: orders.id });

                if (rebound.length) {
                    console.log(`[YandexPoll] order_number=${order.order_number}: re-bound ${order.yandex_id} (${bound.status}) -> ${replacement.id} (${replacement.status})`);
                    await db.insert(order_actions).values({
                        terminal_id: order.terminal_id,
                        order_id: order.id,
                        order_created_at: order.created_at,
                        action: "SET_YANDEX_CLAIM",
                        action_text: `Яндекс Доставка: заявка заменена в кабинете (${order.yandex_id} → ${replacement.id})`,
                        duration: 0,
                    });
                    claimId = replacement.id;
                    current = replacement;
                    // Force the callback below even if the status looks unchanged.
                    order.order_status_id = "";
                }
            }
        }

        // The callback logs a lot and calls claims/info + voice forwarding, so
        // skip it when the claim status already maps to the order's status.
        const mappedStatus = current && orderStatuses.find((s) =>
            s.organization_id === order.organization_id &&
            s.yandex_delivery_statuses?.split(",").map((x: string) => x.trim()).includes(current.status));
        if (mappedStatus && mappedStatus.id === order.order_status_id) {
            continue;
        }

        const handledKey = `yandex_poll_handled:${claimId}`;
        if (current?.status && await alreadyHandled(redis, handledKey, current.status)) {
            continue;
        }

        try {
            const result: any = await processYandexCallback(redis, db, cacheControl, { claim_id: claimId, status: current?.status });
            // `{ success: false }` means claims/info failed: try again next minute.
            if (current?.status && result?.success !== false) {
                await markHandled(redis, handledKey, current.status);
            }
        } catch (e) {
            console.error(`[YandexPoll] processYandexCallback failed for order_number=${order.order_number}`, e);
        }
    }
}
