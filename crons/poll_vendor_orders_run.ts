// One-shot entrypoint for the system crontab (prod runs one compiled binary per job, see
// calculate_courier_performance). Overlap is guarded by `flock -n` in the crontab line.
import { db } from "@api/src/lib/db";
import { CacheControlService } from "@api/src/modules/cache/service";
import Redis from "ioredis";
import { pollNoorOrders, pollYandexOrders } from "./poll_vendor_orders";

const redisClient = new Redis({
    maxRetriesPerRequest: null,
    port: 6379,
    host: "127.0.0.1",
});
const cacheControl = new CacheControlService(db, redisClient);

// Separate try/catch: Noor being unreachable must not stop the Yandex poll.
let failed = false;
try {
    await pollNoorOrders(db, redisClient, cacheControl);
} catch (e) {
    failed = true;
    console.error("[NoorPoll] cycle failed", e);
}
try {
    await pollYandexOrders(db, redisClient, cacheControl);
} catch (e) {
    failed = true;
    console.error("[YandexPoll] cycle failed", e);
}

redisClient.disconnect();
process.exit(failed ? 1 : 0);
