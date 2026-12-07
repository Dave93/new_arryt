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
// (bitrix `cancel-order`) one poll cycle to land first: act only when the stage
// is seen twice. The marker outlives one cycle with slack for a slow one.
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

    const orderStatuses = await cacheControl.getOrderStatuses();
    const closedStatusIds = orderStatuses.filter((s) => s.finish || s.cancel).map((s) => s.id);

    const activeOrders = await db.select({
        id: orders.id,
        order_number: orders.order_number,
        noor_id: orders.noor_id,
        order_status_id: orders.order_status_id,
        organization_id: orders.organization_id,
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
        let claims: any[];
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
                console.error("[YandexPoll] ABORT cycle: claims/search rate limited (429)");
                return;
            }
            if (!res.ok) {
                console.error(`[YandexPoll] order_number=${order.order_number}: claims/search HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
                continue;
            }
            const json: any = await res.json();
            claims = (json.claims ?? []).filter((c: any) =>
                c.route_points?.some((p: any) => p.external_order_id === order.order_number));
        } catch (e) {
            console.error(`[YandexPoll] order_number=${order.order_number}: claims/search failed`, e);
            continue;
        }

        const bound = claims.find((c) => c.id === order.yandex_id);
        let current = bound;
        let claimId = order.yandex_id!;

        if (!bound) {
            console.log(`[YandexPoll] order_number=${order.order_number}: bound claim ${order.yandex_id} is not in the search result, no re-bind`);
        } else if (YANDEX_DEAD_STATUSES.has(bound.status)) {
            const replacement = claims
                .filter((c) => c.id !== order.yandex_id && !YANDEX_DEAD_STATUSES.has(c.status))
                .sort((a, b) => (b.created_ts ?? "").localeCompare(a.created_ts ?? ""))[0];

            // Our own operator cancel (admin) also kills the bound claim; the
            // callback handles that flag, so do not re-bind in that case.
            const ownCancel = await redis.get(`yandex_operator_cancel:${order.yandex_id}`);

            // order_number is unique per organization only: never take a claim another order already holds.
            const heldByOther = replacement
                ? await db.query.orders.findFirst({
                    where: and(eq(orders.yandex_id, replacement.id), ne(orders.id, order.id)),
                    columns: { id: true },
                })
                : undefined;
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
