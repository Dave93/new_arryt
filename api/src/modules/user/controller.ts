import Elysia, { t } from "elysia";
import {
  users,
  otp as otpTable,
  courier_performances,
  users_terminals,
  work_schedules,
  users_work_schedules,
  users_roles,
  roles, terminals, orders, order_status
} from "../../../drizzle/schema";
import {
  eq,
  ne,
  and,
  or,
  ilike,
  desc, sql, gte, lte, SQLWrapper
} from "drizzle-orm";
import { generate } from "otp-generator";
import { addMinutesToDate } from "../../lib/dates";
import { decode, encode } from "../../utils/users";
import dayjs from "dayjs";

import customParseFormat from "dayjs/plugin/customParseFormat";
import isoWeek from "dayjs/plugin/isoWeek";
import { contextWitUser } from "../../context";
import { parseSelectFields } from "../../lib/parseSelectFields";
import { parseFilterFields } from "../../lib/parseFilterFields";
import { UsersModel } from "./dto/list.dto";
import { SelectedFields } from "drizzle-orm/pg-core";
import { verifyJwt } from "../../utils/bcrypt";
import { generateAuthToken } from "../../utils/bcrypt";
import { UserResponseDto } from "./users.dto";
import { JwtPayload } from "../../utils/jwt-payload.dto";
dayjs.extend(customParseFormat);
dayjs.extend(isoWeek);

/// Сколько кодов номер может получить за сутки. Считаются только те,
/// что SMS-провайдер принял, — см. /api/users/send-otp.
const DAILY_OTP_LIMIT = 5;

/// Код, отправленный на номер, которого ещё нет в users (см. send-otp).
const pendingOtpKey = (otpId: string) =>
  `${process.env.PROJECT_PREFIX}:otp:pending:${otpId}`;


type RollCallCourier = {
  id: string;

  first_name: string | null;

  drive_type?: string | null;

  last_name: string | null;

  created_at?: string | null;

  date?: string | null;

  is_late?: boolean | null;

  is_online?: boolean | null;

  phone?: string | null;

  app_version?: string | null;
};

type RollCallItem = {
  id: string;

  name: string;

  couriers: RollCallCourier[];
};

type RollCallUser = {
  id: string;
  first_name: string | null;
  last_name: string | null;
  is_online: boolean;
  drive_type: string | null;
  phone: string;
  app_version?: string;
  daily_garant_id: string | null;
  timesheet_users: {
    id: string | null;
    date: string | null;
    created_at: string | null;
    is_late: boolean | null;
  };
};

type RollCallTerminals = {
  id: string;
  name: string;
  couriers: RollCallUser[];
};

export const UsersController = new Elysia({
  name: "@app/users",
})
  .use(contextWitUser)
  .get("/api/users/me", async ({
      user,
      status
  }) => {
      if (!user) {
          return status(401, "Unauthorized");
      }

      return user.user;
  }, {
    userAuth: true
  })
  .get('/api/users/permissions', async ({
      user,
      status
  }) => {
      if (!user) {
          return status(401, "Unauthorized");
      }

      return {
          permissions: user.access.additionalPermissions
      };
  }, {
    userAuth: true
  })
  .get("/api/users/getme", async ({ user }) => {
    if (!user) {
      return {
        message: "User not found",
      };
    }
    return {
      ...user,
      token: {
        accessToken: '123',
        refreshToken: '123',
        accessTokenExpires: '5h',
      }
    };
  }, {
    userAuth: true
  })
  // Замена GraphQL-мутации reloadUserData: приложение показывает экран
  // "роль не назначена" и должно уметь перечитать доступы, когда роль выдали.
  // Форма ответа совпадает с verify-otp — её разбирает UserData.fromMap.
  .get('/api/users/reload', async ({ user, redis, status }) => {
    if (!user) {
      return status(401, "Unauthorized");
    }

    const cached = await redis.hget(
      `${process.env.PROJECT_PREFIX}_user`,
      user.user.id
    );

    if (!cached) {
      return status(404, { message: "User not found" });
    }

    const parsed = JSON.parse(cached);

    const token = await generateAuthToken({
      id: parsed.user.id,
      phone: parsed.user.phone,
    });

    return {
      token,
      user: parsed.user,
      access: parsed.access,
    };
  }, {
    userAuth: true
  })
  .get('/api/users/my_performance', async ({ user, drizzle, status }) => {
    if (!user) {
      return status(401, "Unauthorized");
    }

    let currentPerformance = {
      id: '',
      courier_id: user.user.id,
      terminal_keys: null,
      rating: 0,
      delivery_count: 0,
      delivery_average_time: 0,
      position: 0,
      total_active_couriers: 0,
      created_at: '',
      created_by: '',
    } as {
      id: string;
      courier_id: string;
      terminal_keys: string | null;
      rating: number;
      delivery_count: number;
      delivery_average_time: number;
      position: number;
      total_active_couriers: number;
      created_at: string | null;
      created_by: string | null;
    };

    let previousPerformance = {
      id: '',
      courier_id: user.user.id,
      terminal_keys: null,
      rating: 0,
      delivery_count: 0,
      delivery_average_time: 0,
      position: 0,
      total_active_couriers: 0,
      created_at: '',
      created_by: '',
    } as {
      id: string;
      courier_id: string;
      terminal_keys: string | null;
      rating: number;
      delivery_count: number;
      delivery_average_time: number;
      position: number;
      total_active_couriers: number;
      created_at: string | null;
      created_by: string | null;
    };

    const performance = await drizzle.select()
      .from(courier_performances)
      .where(eq(courier_performances.courier_id, user.user.id))
      .orderBy(desc(courier_performances.created_at))
      .limit(1)
      .execute();

    if (performance.length > 0) {
      currentPerformance = performance[0];

      const previousPerformanceRecord = await drizzle.select()
        .from(courier_performances)
        .where(
          and(
            eq(courier_performances.courier_id, user.user.id),
            ne(courier_performances.id, currentPerformance.id)
          )
        )
        .orderBy(desc(courier_performances.created_at))
        .limit(1)
        .execute();

      if (previousPerformanceRecord.length > 0) {
        previousPerformance = previousPerformanceRecord[0];
      }
    }

    // Override delivery_count with real-time data from orders (all terminals)
    const startOfMonth = dayjs().startOf('month').format('YYYY-MM-DD HH:mm:ss');
    const endOfMonth = dayjs().endOf('month').format('YYYY-MM-DD HH:mm:ss');
    const realTimeCount = await drizzle.select({
      count: sql<number>`count(*)::int`,
    }).from(orders)
      .leftJoin(order_status, eq(orders.order_status_id, order_status.id))
      .where(and(
        eq(orders.courier_id, user.user.id),
        gte(orders.created_at, startOfMonth),
        lte(orders.created_at, endOfMonth),
        eq(order_status.finish, true),
      )).execute();

    currentPerformance.delivery_count = realTimeCount[0]?.count || 0;

    return {
      currentPerformance,
      previousPerformance,
    };
  }, {
    userAuth: true
  })
  .get(
    "/api/users",
    async ({
      query: { limit, offset, sort, filters, fields, search },
      drizzle,
      user,
      set,
    }) => {
      let res: {
        [key: string]: UsersModel;
      } = {};
      let selectFields: SelectedFields = {};
      if (fields) {
        selectFields = parseSelectFields(fields, users, {
          work_schedules,
        });
      }
      let whereClause: (SQLWrapper | undefined)[] = [];
      if (filters) {
        whereClause = parseFilterFields(filters, users, {
          work_schedules,
          users_terminals,
        });
      }
      if (search && search.trim()) {
        const searchPattern = `%${search.trim()}%`;
        whereClause.push(
          or(
            ilike(users.first_name, searchPattern),
            ilike(users.last_name, searchPattern),
            ilike(users.phone, searchPattern),
          )
        );
      }
      const usersCount = await drizzle
        .select({ count: sql<number>`count(*)` })
        .from(users)
        .where(and(...whereClause))
        .leftJoin(users_terminals, eq(users_terminals.user_id, users.id))
        .execute();

      const usersDbSelect = drizzle
        .select()
        .from(users)
        .where(and(...whereClause))
        .leftJoin(users_terminals, eq(users_terminals.user_id, users.id))
        .limit(+limit)
        .offset(+offset)
        .as("users");

      // @ts-ignore
      const usersList: UsersModel[] = await drizzle
        .select(selectFields)
        .from(usersDbSelect)
        .leftJoin(
          users_work_schedules,
          eq(users.id, users_work_schedules.user_id)
        )
        .leftJoin(
          work_schedules,
          eq(work_schedules.id, users_work_schedules.work_schedule_id)
        )
        .execute();
      usersList.forEach((user) => {
        if (!res[user.id]) {
          res[user.id] = {
            ...user,
            work_schedules: [],
          };
        }
        // @ts-ignore
        if (user.work_schedules) {
          // @ts-ignore
          res[user.id].work_schedules.push(user.work_schedules);
        }
      });

      return {
        total: usersCount[0].count,
        data: Object.values(res),
      };
    },
    {
      permission: 'users.list',
      query: t.Object({
        limit: t.String(),
        offset: t.String(),
        sort: t.Optional(t.String()),
        filters: t.Optional(t.String()),
        fields: t.Optional(t.String()),
        search: t.Optional(t.String()),
      }),
    }
  )
  .get(
    "/api/users/:id",
    async ({ params: { id }, query: { fields }, drizzle, user, set }) => {
      let res: {
        [key: string]: UsersModel;
      } = {};
      let selectFields: SelectedFields = {};
      if (fields) {
        selectFields = parseSelectFields(fields, users, {
          work_schedules,
          terminals,
          users_roles,
          roles
        });
      }
      const usersDbSelect = drizzle
        .select()
        .from(users)
        .where(eq(users.id, id))
        .limit(1)
        .as("users");

      // @ts-ignore
      const usersList: UsersModel[] = await drizzle
        .select(selectFields)
        .from(usersDbSelect)
        .leftJoin(
          users_work_schedules,
          eq(users.id, users_work_schedules.user_id)
        )
        .leftJoin(
          work_schedules,
          eq(work_schedules.id, users_work_schedules.work_schedule_id)
        )
        .leftJoin(
          users_roles,
          eq(users.id, users_roles.user_id)
        )
        .leftJoin(
          roles,
          eq(users_roles.role_id, roles.id)
        )
        .leftJoin(
          users_terminals,
          eq(users_terminals.user_id, users.id)
        )
        .leftJoin(
          terminals,
          eq(users_terminals.terminal_id, terminals.id)
        )
        .execute();
      usersList.forEach((user) => {
        if (!res[user.id]) {
          res[user.id] = {
            ...user,
            work_schedules: [],
            terminals: []
          };
        }
        // @ts-ignore
        if (user.work_schedules) {
          // @ts-ignore
          res[user.id].work_schedules.push(user.work_schedules);
        }

        if (user.terminals) {
          // @ts-ignore
          res[user.id].terminals.push(user.terminals);
        }

        if (user.roles) {
          res[user.id].roles = user.roles;
        }
      });

      const resultUser = Object.values(res)[0];

      if (resultUser.terminals && resultUser.terminals.length > 0) {
        // remove duplicates, check by id field
        resultUser.terminals = resultUser.terminals.filter(
          (terminal, index, self) =>
            index ===
            self.findIndex((t) => t.id === terminal.id)
        );
      }

      if (resultUser.work_schedules && resultUser.work_schedules.length > 0) {
        // remove duplicates, check by id field
        resultUser.work_schedules = resultUser.work_schedules.filter(
          (work_schedule, index, self) =>
            index ===
            self.findIndex((ws) => ws.id === work_schedule.id)
        );
      }

      return {
        data: resultUser,
      };
    },
    {
      permission: 'users.show',
      params: t.Object({
        id: t.String(),
      }),
      query: t.Object({
        fields: t.Optional(t.String()),
      })
    }
  )
  .post('/api/users/login', async ({ body: { login, password }, drizzle, status, redis, cookie, cacheControl }) => {
    let user = await drizzle.select().from(users).where(eq(users.login, login)).limit(1);
    if (user.length === 0) {
      return status(404, {
        message: "User not found",
      });
    }

    if (!user[0].password) {
      return status(404, {
        message: "User has no password",
      });
    }

    const isPasswordValid = await Bun.password.verify(password, user[0].password);
    if (!isPasswordValid) {
      return status(404, {
        message: "Invalid password",
      });
    }

    let currentUser = user[0];

    let userData = await redis.hget(
      `${process.env.PROJECT_PREFIX}_user`,
      currentUser.id
    );

    if (!userData) {
      return status(400, {
        message: "User not found",
      });
    }

    const userParsed = JSON.parse(userData);
    currentUser = userParsed.user;

    if (currentUser!.status == "blocked") {
      return status(400, {
        message: "User is blocked",
      });
    }

    if (currentUser!.status == "inactive") {
      return status(400, {
        message: "User is inactive",
      });
    }
    
    const dto: UserResponseDto = userParsed.user;


    const terminalsList = await drizzle.select({
      terminal_id: users_terminals.terminal_id,
    }).from(users_terminals).where(eq(users_terminals.user_id, currentUser.id));

    const { accessToken, refreshToken } = await cacheControl.setUserSession({
      user: dto,
      access: userParsed.access,
      terminals: terminalsList.map((terminal) => terminal.terminal_id),
    });

    cookie.session.value = accessToken;
    cookie.refreshToken.value = refreshToken;

    if (process.env.ENV === "development") {
      cookie.session.domain = "localhost";
      cookie.refreshToken.domain = "localhost";
      cookie.session.sameSite = "lax"; // или "none" с secure: true
      cookie.refreshToken.sameSite = "lax";
  } else {
      // Use .arryt.uz as the domain to make cookies work across all subdomains
      cookie.session.domain = "arryt.uz";
      cookie.refreshToken.domain = "arryt.uz";
      cookie.session.sameSite = "lax"; // или "none" с secure: true
      cookie.refreshToken.sameSite = "lax";
  }

    return {
      user: dto,
      access: userParsed.access,
      message: "Login successful",
    };
  }, {
    body: t.Object({
      login: t.String(),
      password: t.String(),
    }),
  })
  .post("/api/users/logout", async ({
    cookie,
    cacheControl,
    
}) => {

    if (cookie.session.value && cookie.refreshToken.value) {
        await cacheControl.clearUserSession(cookie.session.value as string, cookie.refreshToken.value as string);
    }

    delete cookie.session.value;
    delete cookie.refreshToken.value;
    
    if (process.env.ENV === "development") {
        cookie.session.domain = "localhost";
        cookie.refreshToken.domain = "localhost";
    } else {
        cookie.session.domain = "arryt.uz";
        cookie.refreshToken.domain = "arryt.uz";
    }

    return {
        message: "Logged out successfully"
    };
}, {
    userAuth: true
})
  .post(
    "/api/users/send-otp",
    async ({ body: { phone }, drizzle, redis, set }) => {
      const normalizedPhone = phone.replace(/[^0-9]/g, "");

      const cooldownKey = `${process.env.PROJECT_PREFIX}:otp:cooldown:${normalizedPhone}`;
      const dailyKey = `${process.env.PROJECT_PREFIX}:otp:daily:${normalizedPhone}`;

      if (await redis.get(cooldownKey)) {
        set.status = 429;
        return {
          message: "OTP already sent recently. Try again in a minute.",
        };
      }

      // Читаем счётчик, а не инкрементим: отказ не должен расходовать квоту,
      // иначе отклонённые запросы накручивают её сами по себе.
      const dailyCount = Number((await redis.get(dailyKey)) || 0);
      if (dailyCount >= DAILY_OTP_LIMIT) {
        set.status = 429;
        return {
          message: "Daily OTP limit reached. Try again later.",
        };
      }

      // Cooldown ставим до отправки — он защищает от долбёжки по эндпоинту
      // независимо от того, дошла ли SMS.
      await redis.set(cooldownKey, "1", "EX", 60);

      const userEntity = (await drizzle.select().from(users).where(eq(users.phone, phone)).limit(1))[0];
      // Статус здесь не раскрываем: эндпоинт без авторизации, и ответ
      // «заблокирован» позволял бы проверить любой номер. О блокировке курьер
      // узнаёт в verify-otp — только введя верный код со своего телефона.

      //Generate OTP
      let otp = generate(6, {
        digits: true,
        upperCaseAlphabets: false,
        lowerCaseAlphabets: false,
        specialChars: false,
      });
      const now = new Date();
      const expiration_time = addMinutesToDate(now, 10);

      let otpEntity: { id: string };
      if (userEntity) {
        [otpEntity] = await drizzle
          .insert(otpTable)
          .values({
            user_id: userEntity.id,
            otp: otp,
            expiry_date: expiration_time.toISOString(),
          })
          .returning({ id: otpTable.id });
      } else {
        // Незнакомый номер: пользователя создаём только в verify-otp, когда
        // владелец номера ввёл верный код. Иначе любой набранный номер
        // оставлял в users пустую запись.
        otpEntity = { id: crypto.randomUUID() };
        await redis.set(
          pendingOtpKey(otpEntity.id),
          JSON.stringify({ phone, otp, expiry_date: expiration_time.toISOString() }),
          "EX",
          10 * 60
        );
      }
      //   const otpEntity = await this.prismaService.otp.create({
      //     data: {
      //       user_id: userEntity.id,
      //       otp: otp,
      //       expiry_date: expiration_time,
      //     },
      //   });

      // Create details object containing the phone number and otp id
      const details = {
        timestamp: now,
        check: phone,
        success: true,
        message: "OTP sent to user",
        otp_id: otpEntity.id,
      };

      // Encrypt the details object
      const encoded = await encode(JSON.stringify(details));

      let message = `Your OTP is ${otp}`;

      // Телефон в логах маскируется до последних четырёх цифр.
      const maskedPhone = `***${normalizedPhone.slice(-4)}`;
      const smsMessageId = Math.floor(Math.random() * 1000001);
      const smsUrl =
        process.env.SMS_API_URL || "https://send.smsxabar.uz/broker-api/send";

      // Send the OTP to the user
      let response: Response | undefined;
      try {
        response = await fetch(smsUrl, {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                recipient: normalizedPhone,
                "message-id": smsMessageId,
                sms: {
                  originator: process.env.SMS_ORIGINATOR || "Chopar",
                  content: {
                    text: message,
                  },
                },
              },
            ],
          }),
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization:
              "Basic " +
              Buffer.from(
                `${process.env.SMS_LOGIN}:${process.env.SMS_PASSWORD}`
              ).toString("base64"),
          },
        });
      } catch (e) {
        console.error(
          `[OTP SMS] send failed: recipient=${maskedPhone} message-id=${smsMessageId} error=${e instanceof Error ? e.message : String(e)}`
        );
      }

      // Квоту тратит только принятая провайдером отправка. Иначе при лежащем
      // SMS-шлюзе пользователь выжигал пять попыток и получал блокировку на
      // сутки, не увидев ни одного кода.
      if (response && response.ok) {
        const dailySent = await redis.incr(dailyKey);
        if (dailySent === 1) {
          await redis.expire(dailyKey, 24 * 60 * 60);
        }
      } else {
        console.error(
          `[OTP SMS] not counted against daily quota: recipient=${maskedPhone} message-id=${smsMessageId} status=${response ? response.status : "no response"}`
        );
      }

      //   let result = new SendOtpToken();
      //   result.details = encoded;
      return {
        details: encoded,
      };
    },
    {
      body: t.Object({
        phone: t.String(),
      }),
    }
  )
  .post(
    "/api/users/verify-otp",
    async ({
      body: { phone, otp, verificationKey, deviceToken, tgId },
      redis,
      set,
      drizzle,
    }) => {
      const currentDate = new Date();

      let decoded;

      //Check if verification key is altered or not and store it in variable decoded after decryption
      try {
        decoded = await decode(verificationKey);
      } catch (err) {
        set.status = 400;
        return {
          message: "Verification key is invalid",
        };
      }
      const obj = JSON.parse(decoded);
      const check_obj = obj.check;

      // Check if the OTP was meant for the same email or phone number for which it is being verified
      if (check_obj != phone) {
        set.status = 400;
        return {
          message: "OTP was not sent to this particular phone number",
        };
      }

      const attemptsKey = `${process.env.PROJECT_PREFIX}:otp:attempts:${obj.otp_id}`;
      const attempts = await redis.incr(attemptsKey);
      if (attempts === 1) {
        await redis.expire(attemptsKey, 10 * 60);
      }
      if (attempts > 5) {
        set.status = 429;
        return {
          message: "Too many attempts. Request a new OTP.",
        };
      }

      let otp_instance = (await drizzle.select().from(otpTable).where(eq(otpTable.id, obj.otp_id)).limit(1))[0];

      // Код для незнакомого номера живёт в Redis, пока его не подтвердят.
      // Верный код — доказательство владения номером: только теперь заводим
      // пользователя и переносим код в otp, дальше общий путь.
      if (!otp_instance) {
        const pendingKey = pendingOtpKey(obj.otp_id);
        const pendingRaw = await redis.get(pendingKey);
        if (pendingRaw) {
          const pending = JSON.parse(pendingRaw) as {
            phone: string;
            otp: string;
            expiry_date: string;
          };
          if (pending.phone === phone) {
            if (otp !== pending.otp) {
              set.status = 400;
              return {
                message: "OTP NOT Matched",
              };
            }
            // del возвращает 1 только одному из параллельных запросов.
            if ((await redis.del(pendingKey)) === 1) {
              let newUser = (await drizzle.select().from(users).where(eq(users.phone, phone)).limit(1))[0];
              if (!newUser) {
                [newUser] = await drizzle
                  .insert(users)
                  .values({
                    phone,
                    is_super_user: false,
                    status: "active",
                    wallet_balance: 0,
                  })
                  .returning();
              }
              [otp_instance] = await drizzle
                .insert(otpTable)
                .values({
                  id: obj.otp_id,
                  user_id: newUser.id,
                  otp: pending.otp,
                  expiry_date: pending.expiry_date,
                })
                .returning();
            }
          }
        }
      }

      //Check if OTP is available in the DB
      if (otp_instance != null) {
        //Check if OTP is already used or not
        if (otp_instance.verified != true) {
          //Check if OTP is expired or not
          if (dayjs(currentDate).isBefore(dayjs(otp_instance.expiry_date))) {
            //Check if OTP is equal to the OTP in the DB
            if (otp === otp_instance.otp) {
              let userData = await redis.hget(
                `${process.env.PROJECT_PREFIX}_user`,
                otp_instance.user_id
              );

              if (!userData) {
                set.status = 400;
                return {
                  message: "User not found",
                };
              }

              const userParsed = JSON.parse(userData);
              const user = userParsed.user;

              // Статус проверяем до того, как потратить код: иначе заблокированный
              // курьер видел «User is blocked», а при повторной отправке того же
              // кода — «код уже использован» и думал, что дело в коде.
              if (user!.status == "blocked") {
                set.status = 400;
                return {
                  message: "User is blocked",
                };
              }
              if (user!.status == "inactive") {
                set.status = 400;
                return {
                  message: "User is inactive",
                };
              }

              otp_instance.verified = true;
              await drizzle
                .update(otpTable)
                .set({
                  verified: true,
                })
                .where(eq(otpTable.id, otp_instance.id))
                .execute();

              if (deviceToken) {
                await drizzle
                  .update(users)
                  .set({
                    fcm_token: deviceToken,
                  })
                  .where(eq(users.id, user!.id))
                  .execute();
              }

              if (tgId) {
                await drizzle
                  .update(users)
                  .set({
                    tg_id: tgId.toString(),
                  })
                  .where(eq(users.id, user!.id))
                  .execute();
              }

              const dto: UserResponseDto = user;

              const payload: JwtPayload = {
                id: user!.id,
                phone: user!.phone,
              };
              const token = await generateAuthToken(payload);

              return {
                token,
                user: dto,
                access: userParsed.access,
              };
              // const response = { Status: 'Success', Details: 'OTP Matched', Check: check };
              // return res.status(200).send(response);
            } else {
              set.status = 400;
              return {
                message: "OTP NOT Matched",
              };
            }
          } else {
            set.status = 400;
            return {
              message: "OTP Expired",
            };
          }
        } else {
          set.status = 400;
          return {
            message: "OTP Already Used",
          };
        }
      } else {
        set.status = 400;
        return {
          message: "OTP Not Found",
        };
      }
    },
    {
      body: t.Object({
        phone: t.String(),
        otp: t.String(),
        verificationKey: t.String(),
        deviceToken: t.Optional(t.String()),
        tgId: t.Optional(t.Number()),
      }),
    }
  )
  .post(
    "/api/users/refresh_token",
    async ({ body: { refresh_token }, set }) => {
      try {
        let jwtResult = await verifyJwt(refresh_token);
        const id = jwtResult.payload.id as string;
        const phone = jwtResult.payload.phone as string;

        return await generateAuthToken({
          id,
          phone,
        });
      } catch (e) {
        // console.log('refresh error', e)
        set.status = 400;
        return {
          message: "Token is invalid",
        };
      }
    },
    {
      body: t.Object({
        refresh_token: t.String(),
      }),
    }
  )

  .post(
    "/api/users",
    async ({ body: { data, fields }, drizzle, user, set, cacheControl }) => {
      let selectFields = { id: users.id };
      if (fields) {
        // @ts-ignore
        selectFields = parseSelectFields(fields, users, {});
      }
      const {
        roles,
        usersTerminals,
        usersWorkSchedules,
        ...fieldValues
      } = data;

      const result = await drizzle
        .insert(users)
        .values({
          ...fieldValues,
          wallet_balance: 0,
        })
        .returning(selectFields);

      const createdUser = result[0];

      await drizzle
        .insert(users_roles)
        .values({
          user_id: createdUser.id,
          role_id: roles,
        })
        .execute();

      if (usersTerminals && usersTerminals.length > 0) {
        await drizzle
          .insert(users_terminals)
          .values(usersTerminals.map(terminal_id => ({
            user_id: createdUser.id,
            terminal_id,
          })))
          .execute();
      }

      if (usersWorkSchedules && usersWorkSchedules.length > 0) {
        await drizzle
          .insert(users_work_schedules)
          .values(usersWorkSchedules.map(work_schedule_id => ({
            user_id: createdUser.id,
            work_schedule_id,
          })))
          .execute();
      }
      await cacheControl.cacheUser(createdUser.id);
      return {
        data: createdUser,
      };
    },
    {
      permission: 'users.create',
      body: t.Object({
        data: t.Object({
          first_name: t.String(),
          last_name: t.String(),
          phone: t.String(),
          status: t.Union([
            t.Literal("active"),
            t.Literal("inactive"),
            t.Literal("blocked"),
          ]),
          drive_type: t.Optional(t.Union([t.Literal("car"), t.Literal("bike"), t.Literal("foot"), t.Literal("bycicle")])),
          roles: t.String(),
          usersTerminals: t.Optional(t.Array(t.String())),
          usersWorkSchedules: t.Optional(t.Array(t.String())),
          daily_garant_id: t.Optional(t.String()),
          max_active_order_count: t.Optional(t.Number()),
          card_name: t.Optional(t.String()),
          card_number: t.Optional(t.String()),
          car_model: t.Optional(t.String()),
          car_number: t.Optional(t.String()),
          is_fired: t.Optional(t.Boolean()),
          fired_reason: t.Optional(t.String()),
          should_rehire: t.Optional(t.Boolean()),
        }),
        fields: t.Optional(t.Array(t.String())),
      }),
    }
  )
  .put(
    "/api/users/:id",
    async ({ params: { id }, body: { data, fields }, drizzle, user, set, cacheControl }) => {
      let selectFields = {};
      if (fields) {
        selectFields = parseSelectFields(fields, users, {});
      }
      const {
        roles,
        usersTerminals,
        usersWorkSchedules,
        doc_files,
        ...fieldValues
      } = data;

      if (fieldValues.password && fieldValues.password.length > 0) {
        fieldValues.password = await Bun.password.hash(fieldValues.password);
      }

      const result = await drizzle
        .update(users)
        .set(fieldValues)
        .where(eq(users.id, id))
        .returning({
          id: users.id,
          first_name: users.first_name,
          last_name: users.last_name,
          phone: users.phone,

        });

      await drizzle.delete(users_roles).where(eq(users_roles.user_id, id)).execute();

      await drizzle
        .insert(users_roles)
        .values({
          user_id: id,
          role_id: roles,
        })
        .execute();

      if (usersTerminals && usersTerminals.length > 0) {
        await drizzle.delete(users_terminals).where(eq(users_terminals.user_id, id)).execute();
        await drizzle
          .insert(users_terminals)
          .values(usersTerminals.map(terminal_id => ({
            user_id: id,
            terminal_id,
          })))
          .execute();
      }

      if (usersWorkSchedules && usersWorkSchedules.length > 0) {
        await drizzle.delete(users_work_schedules).where(eq(users_work_schedules.user_id, id)).execute();
        await drizzle
          .insert(users_work_schedules)
          .values(usersWorkSchedules.map(work_schedule_id => ({
            user_id: id,
            work_schedule_id,
          })))
          .execute();
      }

      await cacheControl.cacheUser(id);
      return {
        data: result[0],
      };
    },
    {
      permission: 'users.edit',
      params: t.Object({
        id: t.String(),
      }),
      body: t.Object({
        data: t.Object({
          first_name: t.String(),
          last_name: t.String(),
          login: t.Optional(t.String()),
          password: t.Optional(t.String()),
          phone: t.String(),
          status: t.Union([
            t.Literal("active"),
            t.Literal("inactive"),
            t.Literal("blocked"),
          ]),
          drive_type: t.Optional(t.Union([t.Literal("car"), t.Literal("bike"), t.Literal("foot"), t.Literal("bycicle")])),
          roles: t.String(),
          usersTerminals: t.Array(t.String()),
          usersWorkSchedules: t.Optional(t.Array(t.String())),
          daily_garant_id: t.Optional(t.Nullable(t.String())),
          max_active_order_count: t.Optional(t.Nullable(t.Number())),
          card_name: t.Optional(t.Nullable(t.String())),
          card_number: t.Optional(t.Nullable(t.String())),
          car_model: t.Optional(t.Nullable(t.String())),
          car_number: t.Optional(t.Nullable(t.String())),
          order_start_date: t.Optional(t.Nullable(t.String())),
          doc_files: t.Optional(t.Nullable(t.Array(t.String()))),
          is_fired: t.Optional(t.Boolean()),
          fired_reason: t.Optional(t.Nullable(t.String())),
          should_rehire: t.Optional(t.Boolean()),
        }),
        fields: t.Optional(t.String()),
      }),
    }
  )

