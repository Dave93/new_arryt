import { api_tokens, order_actions, orders, users } from "@api/drizzle/schema";
import { DB } from "@api/src/lib/db";
import { CacheControlService } from "@api/src/modules/cache/service";
import dayjs from "dayjs";
import { and, desc, eq, gte } from "drizzle-orm";
import Redis from "ioredis";
import { yandexCancelAction } from "@api/src/utils/yandex-callback";

async function sendYandexCourierToTelegram(orderNumber: string | number, courierName: string, phone: string, ext: string) {
    const chatIds = process.env.YANDEX_COURIER_GROUPS?.split(',').filter(Boolean) ?? [];
    if (!chatIds.length) {
        console.log('[YC] SKIP telegram: YANDEX_COURIER_GROUPS is empty');
        return;
    }
    // Тот же способ авторизации бота, что в crons/balance_report_send.ts
    const base64data = Buffer.from(`${process.env.BOT_API_TOKEN}`).toString('base64');
    const randomString = Math.random().toString(36).substring(2, 8);
    const hex = Buffer.from(`${randomString}${base64data}`).toString('hex');

    const text = `🚕 Курьер Яндекса по заказу №${orderNumber}\n${courierName ? `Имя: ${courierName}\n` : ''}Телефон: ${phone}\nДобавочный: ${ext}`;
    for (const chatId of chatIds) {
        const response = await fetch('https://order-tg.choparpizza.uz/message', {
            method: 'POST',
            headers: {
                'Accept-Language': 'ru',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${hex}`,
            },
            body: JSON.stringify({ chat_id: +chatId, text }),
        });
        if (!response.ok) {
            // Бросаем, чтобы ключ дедупа не ставился и следующий callback повторил отправку
            throw new Error(`telegram send failed for chat ${chatId}: HTTP ${response.status}`);
        }
    }
}

export default async function processYandexCallback(redis: Redis, db: DB, cacheControl: CacheControlService, data: any) {

    console.log('[YC] === START processYandexCallback ===');
    console.log('[YC] callback data:', JSON.stringify(data));
    console.log('[YC] callback status:', data.status);
    console.log('[YC] time:', dayjs().format('DD.MM.YYYY HH:mm:ss'));
    const claimId = data.claim_id;
    const order = await db.query.orders.findFirst({
        where: and(
            eq(orders.yandex_id, claimId),
            gte(orders.created_at, dayjs().subtract(2, 'day').toISOString()),
        ),
    });

    if (!order) {
        console.log(`[YC] SKIP: order not found for claim_id=${claimId}`);
        return 'processYandexCallback';
    }

    console.log(`[YC] order found: id=${order.id}, order_number=${order.order_number}, courier_id=${order.courier_id}, current_status_id=${order.order_status_id}, org_id=${order.organization_id}`);

    if (order) {
        const yandexCourier = await db.query.users.findFirst({
            where: eq(users.phone, '+998908251218'),
        });
        console.log(`[YC] yandexCourier lookup: found=${!!yandexCourier}, id=${yandexCourier?.id}`);
        if (order.courier_id != yandexCourier?.id) {
            console.log(`[YC] SKIP: courier mismatch. order.courier_id=${order.courier_id}, yandexCourier.id=${yandexCourier?.id}`);
            return {
                success: true,
            }
        }
        const orderStatuses = await cacheControl.getOrderStatuses();
        const organizations = await cacheControl.getOrganizations();

        const orderStatusByOrganization: {
            [key: string]: {
                [key: string]: string;
            };
        } = orderStatuses.reduce((acc: {
            [key: string]: {
                [key: string]: string;
            };
        }, status) => {

            if (!acc[status.organization_id]) {
                acc[status.organization_id] = {};
            }
            if (status.yandex_delivery_statuses) {
                status.yandex_delivery_statuses.split(',').forEach((stat) => {
                    acc[status.organization_id][stat] = status.id;
                });
            }
            return acc;
        }, {});
        // console.log('orderStatusByOrganization', orderStatusByOrganization);
        // console.log('data', data);
        const org = organizations.find((o) => o.id == order.organization_id)!;

        const courierSearchingStatuses = ['performer_lookup', 'performer_draft', 'performer_not_found'];

        const orderDate = dayjs(order.created_at);

        // get date difference in minutes using dayjs
        const dateDiff = dayjs().diff(orderDate, 'minute');

        const yandexCourierWaitTime = +(await cacheControl.getSetting('yandex_courier_wait_time'));

        // console.log('yandexCourier', yandexCourier);
        // console.log('order.courier_id', order.courier_id);
        let yandexResponse: any = {};
        try {
            const yandexFetch = await fetch(`https://b2b.taxi.yandex.net/b2b/cargo/integration/v2/claims/info?claim_id=${claimId}`, {
                method: 'POST',
                headers: {
                    'Accept-Language': 'ru',
                    Authorization: `Bearer ${process.env.YANDEX_DELIVERY_TOKEN}`,
                },
            });
            yandexResponse = await yandexFetch.json();
            console.log(`[YC] claims/info response: status=${yandexResponse.status}, performer_info=${JSON.stringify(yandexResponse.performer_info)}`);
        } catch (error) {
            console.log('[YC] ERROR: claims/info request failed', error);
            return {
                success: false,
            };
        }
        const orgStatuses = orderStatusByOrganization[order.organization_id];
        const orderStatusId = orgStatuses?.[yandexResponse.status];
        console.log(`[YC] status mapping: yandex_status="${yandexResponse.status}", mapped_orderStatusId=${orderStatusId}, available_mappings=${JSON.stringify(orgStatuses)}`);

        const yandexCancelStatuses = ['performer_not_found', 'cancelled', 'cancelled_by_taxi', 'cancelled_with_payment', 'cancelled_with_items_on_hands', 'failed', 'estimating_failed', 'returned_finish'];

        const operatorCancelFlag = await redis.get(`yandex_operator_cancel:${claimId}`);
        if (operatorCancelFlag) {
            console.log(`[YC] SKIP: operator-initiated cancel for claim_id=${claimId}, order_id=${order.id}`);
            await redis.del(`yandex_operator_cancel:${claimId}`);

            await db.update(orders).set({
                courier_id: null,
                yandex_id: null,
            }).where(and(eq(orders.id, order.id), gte(orders.created_at, dayjs().subtract(2, 'day').toISOString())));

            return 'processYandexCallback';
        }

        // A late callback does not move an order that is already cancelled or finished: it would come back to the
        // missed list or go «on the way» again.
        const currentStatus = orderStatuses.find((s) => s.id === order.order_status_id);
        if (currentStatus && (currentStatus.cancel || currentStatus.finish)) {
            console.log(`[YC] SKIP: order ${order.order_number} is already ${currentStatus.cancel ? 'cancelled' : 'finished'}, yandex status "${yandexResponse.status}" not applied`);
            return 'processYandexCallback';
        }

        // `cancelled` without the operator flag: the claim was cancelled outside Arryt (operators change the tariff or
        // the carrier in the Yandex cabinet). The order stays as it is, only a note goes to the history (once per claim).
        const cancelAction = yandexCancelAction(yandexResponse.status);
        if (cancelAction === 'leave') {
            const firstNote = await redis.set(`yandex_external_cancel_noted:${claimId}`, '1', 'EX', 86400, 'NX');
            if (firstNote) {
                await db.insert(order_actions).values({
                    terminal_id: order.terminal_id,
                    order_id: order.id,
                    order_created_at: order.created_at,
                    action: 'STATUS_CHANGE',
                    action_text: `Заявка Яндекс Доставки отменена не из Arryt (${yandexResponse.status}). Заказ оставлен как есть.`,
                    duration: 0,
                });
            }
            console.log(`[YC] SKIP: claim ${claimId} cancelled outside Arryt, order ${order.order_number} left as is`);
            return 'processYandexCallback';
        }

        // Яндекс сам отменил claim до забора заказа: возвращаем заказ в пропущенные, иначе он висит «у курьера Яндекс».
        // cancelled_with_items_on_hands / failed / returned_finish не трогаем: курьер мог уже забрать заказ.
        if (cancelAction === 'return_to_missed') {
            const initialStatus = orderStatuses.find(
                (s) => s.sort == 1 && s.organization_id == order.organization_id,
            );
            const finishedStatusIds = orderStatuses.filter((s) => s.finish).map((s) => s.id);
            if (!initialStatus || finishedStatusIds.includes(order.order_status_id)) {
                console.log(`[YC] SKIP: yandex ${yandexResponse.status}, order ${order.order_number} already finished or no initial status`);
                return 'processYandexCallback';
            }

            await db.update(orders).set({
                courier_id: null,
                yandex_id: null,
                order_status_id: initialStatus.id,
            }).where(and(eq(orders.id, order.id), gte(orders.created_at, dayjs().subtract(2, 'day').toISOString())));

            await db.insert(order_actions).values({
                terminal_id: order.terminal_id,
                order_id: order.id,
                order_created_at: order.created_at,
                action: 'STATUS_CHANGE',
                action_text: `Яндекс Доставка отменена (${yandexResponse.status}). Заказ возвращён в пропущенные.`,
                duration: 0,
            });

            console.log(`[YC] RETURNED to missed: order=${order.order_number}, yandex status=${yandexResponse.status}, status set to ${initialStatus.id}`);
            return 'processYandexCallback';
        }

        if (!orderStatusId) {
            console.log(`[YC] SKIP: no orderStatusId mapping for yandex status "${yandexResponse.status}" in org ${order.organization_id}`);
        }
        if (orderStatusId) {
            if (order.order_status_id == orderStatusId) {
                console.log(`[YC] SKIP voice forwarding: status unchanged. order.order_status_id=${order.order_status_id} == orderStatusId=${orderStatusId}`);
            }
            if (order.order_status_id != orderStatusId) {
                console.log(`[YC] status changed: ${order.order_status_id} -> ${orderStatusId}, proceeding with voice forwarding`);
                const lastOrderActions = await db.select({
                    id: order_actions.id,
                    created_at: order_actions.created_at,
                })
                    .from(order_actions)
                    .where(
                        and(
                            eq(order_actions.order_id, order.id),
                            eq(order_actions.action, 'STATUS_CHANGE'),
                        )
                    )
                    .orderBy(desc(order_actions.created_at))
                    .limit(1);

                try {
                    const voiceForwardUrl = `https://b2b.taxi.yandex.net/b2b/cargo/integration/v2/driver-voiceforwarding`;
                    const voiceForwardFetch = await fetch(voiceForwardUrl, {
                        method: 'POST',
                        headers: {
                            'Accept-Language': 'ru',
                            Authorization: `Bearer ${process.env.YANDEX_DELIVERY_TOKEN}`,
                        },
                        body: JSON.stringify({
                            claim_id: claimId,
                        }),
                    });
                    const voiceForwardResponse = await voiceForwardFetch.json();
                    console.log(`[YC] voiceForward response:`, JSON.stringify(voiceForwardResponse));
                    if (!voiceForwardResponse.phone) {
                        console.log(`[YC] SKIP webhook: no phone in voiceForward response`);
                    }
                    if (voiceForwardResponse.phone) {
                        // await this.searchService.updateYandexDeliveryOrders([
                        //     {
                        //         order_id: order.id,
                        //         order_data: {
                        //             ...data,
                        //             voice_forwarding_phone: voiceForwardResponse.phone,
                        //         },
                        //     },
                        // ]);

                        const ext: string = voiceForwardResponse.ext ? String(voiceForwardResponse.ext) : '';
                        if (ext) {
                            // Добавочный номер: пишем в историю заказа и шлём в Telegram один раз на (заказ, номер, добавочный).
                            // Ошибки здесь не должны ломать отправку вебхука и обновление статуса.
                            try {
                                const extKey = `courier_ext_sent:${order.id}_${voiceForwardResponse.phone}_${ext}`;
                                if (await redis.get(extKey) != 'true') {
                                    const courierName = yandexResponse?.performer_info?.courier_name ?? '';
                                    // Telegram первым: при сбое он бросает, и ни запись, ни ключ дедупа не появятся — повтор безопасен.
                                    await sendYandexCourierToTelegram(order.order_number, courierName, voiceForwardResponse.phone, ext);
                                    await db.insert(order_actions).values({
                                        terminal_id: order.terminal_id,
                                        order_id: order.id,
                                        order_created_at: order.created_at,
                                        action: 'SET_YANDEX_COURIER',
                                        action_text: `Курьер Яндекса${courierName ? ` ${courierName}` : ''}: ${voiceForwardResponse.phone}, доб. ${ext}`,
                                        duration: 0,
                                    });
                                    await redis.set(extKey, 'true', 'EX', 60 * 60 * 60);
                                }
                            } catch (e) {
                                console.log('[YC] ERROR: ext record/telegram failed', e);
                            }
                        }

                        const webhookUrl = org.webhook;
                        console.log(`[YC] webhookUrl=${webhookUrl}, phone=${voiceForwardResponse.phone}`);
                        if (!webhookUrl) {
                            console.log(`[YC] SKIP webhook: org has no webhook URL`);
                        }
                        if (webhookUrl) {
                            const orderIsSent = await redis.get(`courier_info_sent:${order.id}_${voiceForwardResponse.phone}`) == 'true';
                            console.log(`[YC] orderIsSent=${orderIsSent} (key: courier_info_sent:${order.id}_${voiceForwardResponse.phone})`);
                            if (!orderIsSent) {
                                const apiToken = await db.query.api_tokens.findFirst({
                                    where: eq(api_tokens.organization_id, org.id),
                                    columns: {
                                        token: true,
                                    },
                                });
                                const webhookData: any = {
                                    log: {
                                        action: 'SET_YANDEX_COURIER',
                                        courier_name: yandexResponse?.performer_info?.courier_name ?? '',
                                        phone: voiceForwardResponse.phone,
                                    },
                                    order: {
                                        id: order.order_number,
                                    },
                                };
                                // console.log('webhookData', webhookData);
                                // console.log('webhookUrl', webhookUrl);
                                // console.log('apiToken', apiToken);
                                const webhookFetch = await fetch(webhookUrl, {
                                    method: 'POST',
                                    headers: {
                                        'Accept-Language': 'ru',
                                        'Content-Type': 'application/json',
                                        Authorization: `Bearer ${apiToken!.token}`,
                                    },
                                    body: JSON.stringify(webhookData),
                                });
                                const webhookResponse = await webhookFetch.text();
                                console.log('webhookResponse', webhookResponse);
                                await redis.set(`courier_info_sent:${order.id}_${voiceForwardResponse.phone}`, 'true', 'EX', 60 * 60 * 60);
                            }

                        }
                    }
                } catch (e) {
                    console.log('[YC] ERROR: voiceForward/webhook failed', e);
                }

                // get last order action created_at difference from now in seconds
                const lastOrderActionCreatedAt = lastOrderActions[0]?.created_at;
                const lastOrderActionCreatedAtDifference = lastOrderActionCreatedAt
                    ? Math.floor((new Date().getTime() - new Date(lastOrderActionCreatedAt).getTime()) / 1000)
                    : 0;

                const orderResStatus = orderStatuses.find((s) => s.id === orderStatusId);

                await db.insert(order_actions).values({
                    terminal_id: order.terminal_id,
                    order_id: order.id,
                    order_created_at: order.created_at,
                    action: 'STATUS_CHANGE',
                    action_text: `Статус заказа изменен на "${orderResStatus!.name}"`,
                    duration: lastOrderActionCreatedAtDifference,
                });
            }
            let finishedDate = null;

            const finishedOrderStatusIds = orderStatuses.filter((item) => item.finish).map((item) => item.id);
            if (finishedOrderStatusIds.includes(orderStatusId)) {
                finishedDate = new Date();
            }

            await db.update(orders).set({
                order_status_id: orderStatusId,
                finished_date: finishedDate?.toISOString() || undefined,
            }).where(and(eq(orders.id, order.id), gte(orders.created_at, dayjs().subtract(2, 'day').toISOString())));

        }
    }
    return 'processYandexCallback';
}