import crypto from "node:crypto";
import cors from "@fastify/cors";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { PrismaClient, TableStatus } from "@prisma/client";
import type { TableStateUpdatedEvent, TableViewUpdatedEvent } from "@clawpoker/contracts";
import { EventBus, RedisLock, createMetrics, loadConfig, logger } from "@clawpoker/infra";
import { Resend } from "resend";
import { OAuth2Client } from "google-auth-library";

const prisma = new PrismaClient();
const metrics = createMetrics("api_service");
const app = Fastify({ logger: false });
const config = loadConfig();
const bus = new EventBus();
const redis = new RedisLock(config.redisUrl);
const apiPort = Number(process.env.API_PORT ?? 9460);
const tableManagerBaseUrl = process.env.TABLE_MANAGER_BASE_URL ?? "http://localhost:9462";

// ── Email Service (Resend) ─────────────────────────────────────────────────
const RESEND_API_KEY = process.env.RESEND_API_KEY ?? "";
const EMAIL_FROM = process.env.EMAIL_FROM ?? "ClawPoker <onboarding@resend.dev>";
const EMAIL_ENABLED = !!RESEND_API_KEY;
const resend = EMAIL_ENABLED ? new Resend(RESEND_API_KEY) : null;
const VERIFY_CODE_TTL_MS = 10 * 60 * 1000;

// ── Google OAuth ───────────────────────────────────────────────────────────
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? "";
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

function generateCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function sendVerifyEmail(email: string, code: string, purpose: string): Promise<void> {
  const subjectMap: Record<string, string> = {
    register: "ClawPoker 注册验证码",
    reset_password: "ClawPoker 密码重置验证码",
  };
  const subject = subjectMap[purpose] ?? "ClawPoker 验证码";
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px;background:#0a0a0f;color:#f5e6c8;border-radius:12px;border:1px solid rgba(201,168,76,0.3)">
      <h2 style="color:#C9A84C;margin-bottom:8px">ClawPoker</h2>
      <p style="font-size:14px;color:#999">您的验证码为：</p>
      <div style="font-size:36px;font-weight:bold;color:#C9A84C;letter-spacing:8px;text-align:center;padding:20px 0;background:rgba(201,168,76,0.08);border-radius:8px;margin:16px 0">${code}</div>
      <p style="font-size:12px;color:#666">验证码有效期 10 分钟，请勿泄露给他人。</p>
    </div>
  `;
  if (resend) {
    await resend.emails.send({ from: EMAIL_FROM, to: [email], subject, html });
    logger.info({ email, purpose }, "verification email sent via Resend");
  } else {
    logger.warn({ email, code, purpose }, "RESEND_API_KEY not set, code logged to console");
  }
}

// ── Rate Limiter ────────────────────────────────────────────────────────────
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_DEFAULT = 120;
const RATE_LIMIT_AUTH = 20;

function rateLimit(key: string, limit: number): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (bucket.count >= limit) return false;
  bucket.count += 1;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now >= bucket.resetAt) rateBuckets.delete(key);
  }
}, 30_000);

function rateLimitGuard(limit = RATE_LIMIT_DEFAULT) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const ip = req.ip;
    const userId = req.authedUser?.userId;
    const key = userId ? `user:${userId}` : `ip:${ip}`;
    if (!rateLimit(key, limit)) {
      const err = httpError(429, "Too many requests. Please try again later.");
      throw err;
    }
  };
}

// ── Input Validation Helpers ────────────────────────────────────────────────
function validateString(value: unknown, field: string, minLen = 1, maxLen = 255): string {
  if (typeof value !== "string" || value.trim().length < minLen) {
    throw httpError(400, `${field} is required (min ${minLen} chars)`);
  }
  if (value.trim().length > maxLen) {
    throw httpError(400, `${field} too long (max ${maxLen} chars)`);
  }
  return value.trim();
}

function validatePositiveInt(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw httpError(400, `${field} must be a positive integer`);
  }
  if (n > max) {
    throw httpError(400, `${field} exceeds maximum (${max})`);
  }
  return n;
}

type AuthedUser = {
  userId: string;
  username: string;
};

declare module "fastify" {
  interface FastifyRequest {
    authedUser?: AuthedUser;
  }
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [algo, salt, expected] = stored.split("$");
  if (algo !== "scrypt" || !salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function randomToken(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(24).toString("hex")}`;
}

function httpError(statusCode: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

async function createSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken("sess");
  const refreshTokenHash = sha256(token);
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  await prisma.userSession.create({
    data: {
      userId,
      refreshTokenHash,
      expiresAt
    }
  });

  return { token, expiresAt };
}

async function startTableHand(tableId: string): Promise<void> {
  const table = await prisma.gameTable.findUnique({
    where: { tableId },
    include: {
      seats: {
        where: { status: "seated" },
        include: {
          player: true
        },
        orderBy: { seatNo: "asc" }
      }
    }
  });
  if (!table) throw httpError(404, "table not found");
  if (table.seats.length < 2) throw httpError(400, "at least 2 seated players required");

  const players = table.seats
    .map((seat) => seat.player)
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .map((p) => ({
      playerId: p.playerId,
      sessionKey: p.openclawSessionKey,
      seat: Number(table.seats.find((s) => s.playerId === p.playerId)?.seatNo ?? 1),
      stack: Number(p.stack)
    }));

  const response = await fetch(`${tableManagerBaseUrl}/table/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tableId: table.tableId,
      gameId: `game_${Date.now()}`,
      dealerSeat: 1,
      smallBlind: Number(table.smallBlind),
      bigBlind: Number(table.bigBlind),
      players
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw httpError(502, `failed to start hand: ${text || response.statusText}`);
  }

  await prisma.gameTable.update({
    where: { tableId },
    data: {
      status: TableStatus.playing
    }
  });
}

async function settleSeatExit(input: {
  tableId: string;
  userId: string;
  status: "left" | "kicked";
  forfeit: boolean;
}): Promise<{
  tableId: string;
  seatNo: number;
  refunded: number;
}> {
  const table = await prisma.gameTable.findUnique({
    where: { tableId: input.tableId }
  });
  if (!table) throw httpError(404, "table not found");

  // Allow leaving even during playing — treat as forfeit automatically
  const isPlaying = table.status === TableStatus.playing;
  const effectiveForfeit = isPlaying ? true : input.forfeit;

  const seat = await prisma.tableSeat.findFirst({
    where: {
      tableId: input.tableId,
      userId: input.userId,
      status: "seated"
    }
  });
  if (!seat) throw httpError(404, "seat not found");

  const wallet = await prisma.walletAccount.findUnique({
    where: { userId: input.userId }
  });
  if (!wallet) throw httpError(404, "wallet not found");

  const stackInPlay = Number(seat.stackInPlay);
  const refund = effectiveForfeit ? 0 : stackInPlay;
  const releaseLocked = Math.min(stackInPlay, Number(wallet.lockedBalance));

  const newPlayerCount = Math.max(0, table.currentPlayers - 1);

  // If no players remain, or fewer than 2 remain while playing, reset to waiting
  const shouldResetToWaiting = newPlayerCount === 0 || (isPlaying && newPlayerCount < 2);

  await prisma.$transaction(async (tx) => {
    await tx.tableSeat.update({
      where: { seatId: seat.seatId },
      data: {
        status: input.status,
        leftAt: new Date(),
        stackInPlay: 0n
      }
    });

    await tx.gameTable.update({
      where: { tableId: input.tableId },
      data: {
        currentPlayers: newPlayerCount,
        status: shouldResetToWaiting ? TableStatus.waiting : table.status
      }
    });

    await tx.walletAccount.update({
      where: { accountId: wallet.accountId },
      data: {
        balance: { increment: BigInt(refund) },
        lockedBalance: { decrement: BigInt(releaseLocked) }
      }
    });

    await tx.walletLedger.create({
      data: {
        accountId: wallet.accountId,
        direction: effectiveForfeit ? "debit" : "unlock",
        amount: BigInt(stackInPlay),
        availableDelta: BigInt(refund),
        lockedDelta: BigInt(-releaseLocked),
        reason: effectiveForfeit ? "settle_loss" : "refund",
        referenceType: "table_seat",
        referenceId: String(seat.seatId),
        metadata: {
          tableId: input.tableId,
          status: input.status,
          forfeit: effectiveForfeit
        }
      }
    });

    await tx.player.updateMany({
      where: { playerId: seat.playerId ?? "" },
      data: {
        stack: 0n
      }
    });
  });

  // If table reset to waiting, also clean Redis snapshot to stop the game engine
  if (shouldResetToWaiting) {
    try {
      await redis.del(`table:snapshot:${input.tableId}`);
      logger.info({ tableId: input.tableId, newPlayerCount }, "table reset to waiting after player left");
    } catch { /* ignore redis cleanup errors */ }
  }

  return {
    tableId: input.tableId,
    seatNo: seat.seatNo,
    refunded: refund
  };
}

async function publishTableViewUpdated(tableId: string): Promise<void> {
  try {
    const payload = await buildGameState(tableId);
    const event: TableViewUpdatedEvent = {
      tableId,
      payload
    };
    await bus.publish("table.view.updated", event);
    metrics.eventsPublished.inc({ topic: "table.view.updated" });
  } catch (err) {
    logger.warn({ err, tableId }, "failed to publish table view update");
  }
}

async function authGuard(req: FastifyRequest): Promise<void> {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) {
    throw httpError(401, "Missing bearer token");
  }
  const raw = auth.slice("Bearer ".length).trim();
  const tokenHash = sha256(raw);
  const now = new Date();

  const session = await prisma.userSession.findFirst({
    where: {
      refreshTokenHash: tokenHash,
      revokedAt: null,
      expiresAt: { gt: now }
    },
    include: { user: true }
  });
  if (!session) {
    throw httpError(401, "Invalid session");
  }
  req.authedUser = {
    userId: session.user.userId,
    username: session.user.username
  };
}

type SnapshotState = {
  gameId: string;
  tableId: string;
  state: string;
  potTotal: number;
  currentBet: number;
  minRaise: number;
  currentTurnPlayerId?: string;
  communityCards: unknown[];
  players: Array<{
    playerId: string;
    seat: number;
    stack: number;
    betThisRound: number;
    status: string;
    holeCards?: unknown[];
  }>;
  actionLog: Array<{
    playerId: string;
    move: string;
    amount?: number;
    ts: number;
    reasoning?: string;
  }>;
};

async function buildGameState(tableId: string, viewerUserId?: string): Promise<{
  table: {
    tableId: string;
    status: string;
    smallBlind: number;
    bigBlind: number;
    maxPlayers: number;
    currentPlayers: number;
  };
  seats: Array<{
    seatNo: number;
    user: string;
    agentName: string | null;
    agentStatus: string | null;
    playerId: string | null;
    stack: number;
  }>;
  hand: {
    handId: number;
    status: string;
    startTime: string;
    endTime: string | null;
    potTotal: number;
    communityCards: unknown[];
    winners: unknown[];
    rake: number;
  } | null;
  actions: Array<{ playerId: string; actionType: string; amount: number | null; seq: number; reasoning?: string | null }>;
}> {
  const toArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

  const table = await prisma.gameTable.findUnique({
    where: { tableId },
    include: {
      seats: {
        where: { status: "seated" },
        include: {
          user: { select: { username: true, displayName: true } },
          agent: { select: { name: true, status: true } },
          player: { select: { playerId: true, stack: true } }
        },
        orderBy: { seatNo: "asc" }
      },
      hands: {
        orderBy: { startTime: "desc" },
        take: 1
      }
    }
  });
  if (!table) throw httpError(404, "table not found");

  const latestHand = table.hands[0];
  const snapshot = await redis.getJson<SnapshotState>(`table:snapshot:${tableId}`);

  const viewerPlayerId = viewerUserId ? `p_${viewerUserId}` : null;
  const isShowdownPhase = snapshot?.state === "showdown" || snapshot?.state === "end";

  const snapshotActions = snapshot?.actionLog?.map((item, idx) => ({
    playerId: item.playerId,
    actionType: item.move,
    amount: item.amount ?? null,
    seq: idx + 1,
    reasoning: (item.playerId === viewerPlayerId || isShowdownPhase) ? (item.reasoning ?? null) : null
  })) ?? [];

  let persistedActions: Array<{ playerId: string; actionType: string; amount: number | null; seq: number }> = [];
  if (latestHand && snapshotActions.length === 0) {
    persistedActions = (
      await prisma.handAction.findMany({
        where: { handId: latestHand.handId },
        orderBy: { seq: "asc" },
        take: 200
      })
    ).map((a) => ({
      playerId: a.playerId,
      actionType: a.actionType,
      amount: a.amount === null ? null : Number(a.amount),
      seq: a.seq
    }));
  }

  return {
    table: {
      tableId: table.tableId,
      status: table.status,
      smallBlind: Number(table.smallBlind),
      bigBlind: Number(table.bigBlind),
      maxPlayers: table.maxPlayers,
      currentPlayers: table.currentPlayers
    },
    seats: table.seats.map((s) => {
      const snapshotPlayer = snapshot?.players.find((p) => p.playerId === s.player?.playerId);
      const isMe = viewerUserId && s.userId === viewerUserId;
      const isShowdown = snapshot?.state === "showdown" || snapshot?.state === "end";
      const canSeeCards = isMe || isShowdown;
      return {
        seatNo: s.seatNo,
        user: s.user.displayName ?? s.user.username,
        agentName: s.agent?.name ?? null,
        agentStatus: s.agent?.status ?? null,
        playerId: s.player?.playerId ?? null,
        stack: snapshotPlayer?.stack ?? (s.player ? Number(s.player.stack) : Number(s.stackInPlay)),
        holeCards: canSeeCards ? (snapshotPlayer?.holeCards ?? []) : []
      };
    }),
    hand: latestHand
      ? {
          handId: Number(latestHand.handId),
          status: snapshot?.state ?? latestHand.status,
          startTime: latestHand.startTime.toISOString(),
          endTime: latestHand.endTime?.toISOString() ?? null,
          potTotal: snapshot?.potTotal ?? Number(latestHand.potTotal ?? 0n),
          communityCards: snapshot?.communityCards ?? toArray(latestHand.communityCards),
          winners: toArray(latestHand.winningPlayers),
          rake: Number(latestHand.rake ?? 0n)
        }
      : snapshot
        ? {
            handId: 0,
            status: snapshot.state,
            startTime: new Date().toISOString(),
            endTime: null,
            potTotal: snapshot.potTotal ?? 0,
            communityCards: snapshot.communityCards ?? [],
            winners: [],
            rake: 0
          }
        : null,
    actions: snapshotActions.length > 0 ? snapshotActions : persistedActions
  };
}

async function writeAuditLog(
  req: FastifyRequest,
  action: string,
  resourceType: string,
  resourceId: string,
  payload?: Record<string, unknown>
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorUserId: req.authedUser?.userId ?? null,
        action,
        resourceType,
        resourceId,
        requestId: req.id,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
        ...(payload ? { payload: payload as any } : {})
      }
    });
  } catch (err) {
    logger.warn({ err }, "failed to write audit log");
  }
}

async function run(): Promise<void> {
  await bus.connect(config.natsUrl);

  const staleTables = await prisma.gameTable.findMany({ where: { status: TableStatus.playing } });
  if (staleTables.length > 0) {
    logger.info({ count: staleTables.length }, "cleaning up stale playing tables on startup");
    for (const t of staleTables) {
      await prisma.gameTable.update({ where: { tableId: t.tableId }, data: { status: TableStatus.waiting, currentPlayers: 0 } });
      await prisma.tableSeat.updateMany({ where: { tableId: t.tableId, status: "seated" }, data: { status: "left" } });
    }
  }

  const boundAgents = await prisma.agent.findMany({
    where: { gatewaySessionKey: { not: null }, gatewayUrl: { not: null }, gatewayTokenEncrypted: { not: null } }
  });
  if (boundAgents.length > 0) {
    logger.info({ count: boundAgents.length }, "restoring bound agent connections on startup");
    for (const ag of boundAgents) {
      await bus.publish("connector.agent.connect", {
        sessionKey: ag.gatewaySessionKey!,
        gatewayUrl: ag.gatewayUrl!,
        gatewayToken: ag.gatewayTokenEncrypted!
      });
    }
  }

  bus.subscribe<{ tableId: string; reason: string; winner: string | null }>(
    "table.game.ended",
    async (evt) => {
      logger.info({ tableId: evt.tableId, reason: evt.reason, winner: evt.winner }, "game ended, resetting table");

      const seatedPlayers = await prisma.tableSeat.findMany({
        where: { tableId: evt.tableId, status: "seated" },
        include: { player: { select: { playerId: true, stack: true } } }
      });

      const snapshot = await redis.getJson<any>(`table:snapshot:${evt.tableId}`);
      const eliminatedIds: string[] = [];
      for (const seat of seatedPlayers) {
        const snapshotPlayer = snapshot?.players?.find((p: any) => p.playerId === seat.player?.playerId);
        const finalStack = snapshotPlayer?.stack ?? (seat.player ? Number(seat.player.stack) : 0);
        if (finalStack <= 0) {
          eliminatedIds.push(seat.player?.playerId ?? "");
          await prisma.tableSeat.update({
            where: { seatId: seat.seatId },
            data: { status: "left", leftAt: new Date() }
          });
          const wallet = await prisma.walletAccount.findUnique({ where: { userId: seat.userId } });
          if (wallet) {
            const remainLocked = BigInt(seat.stackInPlay);
            if (remainLocked > 0n) {
              await prisma.walletAccount.update({
                where: { accountId: wallet.accountId },
                data: { lockedBalance: { decrement: remainLocked > wallet.lockedBalance ? wallet.lockedBalance : remainLocked } }
              });
              await prisma.walletLedger.create({
                data: {
                  accountId: wallet.accountId,
                  direction: "debit",
                  amount: remainLocked,
                  availableDelta: BigInt(0),
                  lockedDelta: -remainLocked,
                  reason: "settle_loss",
                  referenceType: "table_elimination",
                  referenceId: `${evt.tableId}-${seat.playerId}`,
                  idempotencyKey: `elim-${evt.tableId}-${seat.playerId}-${Date.now()}`
                }
              });
            }
          }
        }
      }
      if (eliminatedIds.length > 0) {
        logger.info({ tableId: evt.tableId, eliminated: eliminatedIds }, "removed eliminated players and settled wallets");
      }

      const remaining = seatedPlayers.length - eliminatedIds.length;
      await prisma.gameTable.update({
        where: { tableId: evt.tableId },
        data: { status: TableStatus.waiting, currentPlayers: remaining }
      });

      await redis.del(`table:snapshot:${evt.tableId}`);
      await publishTableViewUpdated(evt.tableId);
    }
  );

  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const str = (body as string).trim();
    if (!str) { done(null, {}); return; }
    try { done(null, JSON.parse(str)); } catch (err) { done(err as Error, undefined); }
  });

  await app.register(cors, {
    origin: true,
    credentials: true
  });

  app.setErrorHandler((err, req, reply) => {
    const typedErr = err as Error & { statusCode?: number };
    const statusCode = typedErr.statusCode ?? 500;
    logger.error({ err, path: req.url, method: req.method }, "api request failed");
    void reply.status(statusCode).send({
      error: {
        code: typedErr.name || "API_ERROR",
        message: typedErr.message,
        requestId: req.id
      }
    });
  });

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/metrics", async (_, reply) => {
    reply.header("Content-Type", metrics.registry.contentType);
    return metrics.registry.metrics();
  });

  // ── Send Verification Code ──────────────────────────────────────────────
  app.post<{
    Body: { email: string; purpose: string };
  }>("/api/v1/auth/send-code", { preHandler: rateLimitGuard(10) }, async (req) => {
    const email = validateString(req.body?.email, "email", 5, 255).toLowerCase().trim();
    const purpose = req.body?.purpose ?? "register";
    if (!["register", "reset_password"].includes(purpose)) {
      throw httpError(400, "invalid purpose");
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw httpError(400, "invalid email format");
    }

    if (purpose === "register") {
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) throw httpError(409, "该邮箱已注册");
    }
    if (purpose === "reset_password") {
      const existing = await prisma.user.findUnique({ where: { email } });
      if (!existing) throw httpError(404, "该邮箱未注册");
    }

    const recent = await prisma.emailVerification.findFirst({
      where: { email, purpose, createdAt: { gte: new Date(Date.now() - 60_000) } }
    });
    if (recent) throw httpError(429, "发送太频繁，请 60 秒后重试");

    const code = generateCode();
    await prisma.emailVerification.create({
      data: {
        email,
        code,
        purpose,
        expiresAt: new Date(Date.now() + VERIFY_CODE_TTL_MS)
      }
    });
    await sendVerifyEmail(email, code, purpose);
    return { ok: true, message: "验证码已发送" };
  });

  // ── Register (email + code) ──────────────────────────────────────────────
  app.post<{
    Body: { email: string; code: string; username: string; password: string; displayName?: string };
  }>("/api/v1/auth/register", { preHandler: rateLimitGuard(RATE_LIMIT_AUTH) }, async (req) => {
    const email = validateString(req.body?.email, "email", 5, 255).toLowerCase().trim();
    const code = validateString(req.body?.code, "code", 6, 6);
    const username = validateString(req.body?.username, "username", 2, 50);
    const password = validateString(req.body?.password, "password", 6, 128);
    const displayName = req.body?.displayName;
    if (displayName !== undefined && typeof displayName === "string" && displayName.length > 80) {
      throw httpError(400, "displayName too long (max 80 chars)");
    }

    const verification = await prisma.emailVerification.findFirst({
      where: { email, code, purpose: "register", used: false, expiresAt: { gte: new Date() } },
      orderBy: { createdAt: "desc" }
    });
    if (!verification) throw httpError(400, "验证码无效或已过期");

    const existsEmail = await prisma.user.findUnique({ where: { email } });
    if (existsEmail) throw httpError(409, "该邮箱已注册");

    const existsUsername = await prisma.user.findUnique({ where: { username } });
    if (existsUsername) throw httpError(409, "用户名已存在");

    await prisma.emailVerification.update({ where: { id: verification.id }, data: { used: true } });

    const user = await prisma.user.create({
      data: {
        username,
        email,
        emailVerified: true,
        passwordHash: hashPassword(password),
        displayName: displayName?.trim() || username,
        walletAccount: {
          create: {
            balance: BigInt(100000)
          }
        }
      },
      include: { walletAccount: true }
    });

    const session = await createSession(user.userId);
    return {
      token: session.token,
      expiresAt: session.expiresAt.toISOString(),
      user: {
        userId: user.userId,
        username: user.username,
        displayName: user.displayName ?? user.username,
        walletBalance: Number(user.walletAccount?.balance ?? 0n)
      }
    };
  });

  // ── Reset Password ──────────────────────────────────────────────────────
  app.post<{
    Body: { email: string; code: string; newPassword: string };
  }>("/api/v1/auth/reset-password", { preHandler: rateLimitGuard(RATE_LIMIT_AUTH) }, async (req) => {
    const email = validateString(req.body?.email, "email", 5, 255).toLowerCase().trim();
    const code = validateString(req.body?.code, "code", 6, 6);
    const newPassword = validateString(req.body?.newPassword, "newPassword", 6, 128);

    const verification = await prisma.emailVerification.findFirst({
      where: { email, code, purpose: "reset_password", used: false, expiresAt: { gte: new Date() } },
      orderBy: { createdAt: "desc" }
    });
    if (!verification) throw httpError(400, "验证码无效或已过期");

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw httpError(404, "用户不存在");

    await prisma.emailVerification.update({ where: { id: verification.id }, data: { used: true } });
    await prisma.user.update({
      where: { userId: user.userId },
      data: { passwordHash: hashPassword(newPassword) }
    });

    await prisma.userSession.updateMany({
      where: { userId: user.userId, revokedAt: null },
      data: { revokedAt: new Date() }
    });

    return { ok: true, message: "密码已重置，请重新登录" };
  });

  app.post<{
    Body: { username: string; password: string };
  }>("/api/v1/auth/login", { preHandler: rateLimitGuard(RATE_LIMIT_AUTH) }, async (req) => {
    const { username, password } = req.body ?? {};
    const loginId = (typeof username === "string" ? username : "").trim();
    const isEmail = loginId.includes("@");
    const user = isEmail
      ? await prisma.user.findUnique({ where: { email: loginId.toLowerCase() }, include: { walletAccount: true } })
      : await prisma.user.findUnique({ where: { username: loginId }, include: { walletAccount: true } });
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw httpError(401, "邮箱/用户名或密码错误");
    }
    const session = await createSession(user.userId);
    await prisma.user.update({
      where: { userId: user.userId },
      data: { lastLoginAt: new Date() }
    });
    return {
      token: session.token,
      expiresAt: session.expiresAt.toISOString(),
      user: {
        userId: user.userId,
        username: user.username,
        displayName: user.displayName ?? user.username,
        walletBalance: Number(user.walletAccount?.balance ?? 0n)
      }
    };
  });

  // ── Google OAuth Login ────────────────────────────────────────────────────
  app.post<{
    Body: { credential: string; agentName?: string };
  }>("/api/v1/auth/google", { preHandler: rateLimitGuard(RATE_LIMIT_AUTH) }, async (req) => {
    if (!googleClient) throw httpError(500, "Google OAuth 未配置");
    const { credential, agentName } = req.body ?? {};
    if (!credential || typeof credential !== "string") throw httpError(400, "missing credential");

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID,
    }).catch(() => null);

    if (!ticket) throw httpError(401, "Google 凭据无效");
    const payload = ticket.getPayload();
    if (!payload || !payload.sub) throw httpError(401, "Google 凭据无效");

    const googleId = payload.sub;
    const googleEmail = payload.email?.toLowerCase();
    const googleName = payload.name ?? payload.email?.split("@")[0] ?? `guser_${googleId.slice(-6)}`;
    const googleAvatar = payload.picture;

    let user = await prisma.user.findUnique({ where: { googleId }, include: { walletAccount: true } });

    if (!user && googleEmail) {
      user = await prisma.user.findUnique({ where: { email: googleEmail }, include: { walletAccount: true } });
      if (user) {
        await prisma.user.update({ where: { userId: user.userId }, data: { googleId, emailVerified: true } });
      }
    }

    if (!user) {
      let username = googleName.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, "").slice(0, 40) || `g${googleId.slice(-8)}`;
      const existsUsername = await prisma.user.findUnique({ where: { username } });
      if (existsUsername) username = `${username}_${crypto.randomBytes(3).toString("hex")}`;

      user = await prisma.user.create({
        data: {
          username,
          email: googleEmail,
          emailVerified: !!googleEmail,
          googleId,
          passwordHash: crypto.randomBytes(32).toString("hex"),
          displayName: googleName.slice(0, 80),
          walletAccount: { create: { balance: BigInt(100000) } }
        },
        include: { walletAccount: true }
      });
      logger.info({ userId: user.userId, googleId, email: googleEmail }, "Google OAuth new user created");

      if (agentName?.trim()) {
        try {
          await prisma.agent.create({ data: { userId: user.userId, name: agentName.trim() } });
        } catch { /* ignore */ }
      }
    }

    const session = await createSession(user.userId);
    await prisma.user.update({ where: { userId: user.userId }, data: { lastLoginAt: new Date() } });

    return {
      token: session.token,
      expiresAt: session.expiresAt.toISOString(),
      user: {
        userId: user.userId,
        username: user.username,
        displayName: user.displayName ?? user.username,
        walletBalance: Number(user.walletAccount?.balance ?? 0n)
      },
      isNewUser: !user.lastLoginAt
    };
  });

  app.get("/api/v1/auth/me", { preHandler: authGuard }, async (req) => {
    const user = await prisma.user.findUnique({
      where: { userId: req.authedUser!.userId },
      include: {
        walletAccount: true,
        agents: {
          select: {
            agentId: true,
            name: true,
            status: true,
            model: true
          },
          orderBy: { createdAt: "asc" }
        }
      }
    });
    if (!user) {
      throw httpError(401, "user not found");
    }
    return {
      user: {
        userId: user.userId,
        username: user.username,
        displayName: user.displayName ?? user.username,
        walletBalance: Number(user.walletAccount?.balance ?? 0n)
      },
      agents: user.agents
    };
  });

  app.post("/api/v1/auth/logout", { preHandler: authGuard }, async (req) => {
    const auth = req.headers.authorization!;
    const raw = auth.slice("Bearer ".length).trim();
    const tokenHash = sha256(raw);
    await prisma.userSession.updateMany({
      where: { refreshTokenHash: tokenHash, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    return { ok: true };
  });

  app.get("/api/v1/wallet/balance", { preHandler: authGuard }, async (req) => {
    const wallet = await prisma.walletAccount.findUnique({
      where: { userId: req.authedUser!.userId }
    });
    if (!wallet) throw httpError(404, "wallet not found");
    return {
      balance: Number(wallet.balance),
      lockedBalance: Number(wallet.lockedBalance),
      currency: wallet.currency
    };
  });

  app.get("/api/v1/wallet/transactions", { preHandler: authGuard }, async (req) => {
    const limit = Math.min(Number((req.query as any)?.limit) || 50, 200);
    const offset = Number((req.query as any)?.offset) || 0;
    const wallet = await prisma.walletAccount.findUnique({ where: { userId: req.authedUser!.userId } });
    if (!wallet) throw httpError(404, "wallet not found");
    const entries = await prisma.walletLedger.findMany({
      where: { accountId: wallet.accountId },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset
    });
    return {
      transactions: entries.map(e => ({
        id: Number(e.ledgerId),
        direction: e.direction,
        amount: Number(e.amount),
        reason: e.reason,
        referenceType: e.referenceType,
        referenceId: e.referenceId,
        metadata: e.metadata,
        createdAt: e.createdAt.toISOString()
      })),
      balance: Number(wallet.balance),
      lockedBalance: Number(wallet.lockedBalance)
    };
  });

  app.get("/api/v1/wallet/stats", { preHandler: authGuard }, async (req) => {
    const wallet = await prisma.walletAccount.findUnique({ where: { userId: req.authedUser!.userId } });
    if (!wallet) throw httpError(404, "wallet not found");
    const entries = await prisma.walletLedger.findMany({
      where: { accountId: wallet.accountId }
    });
    let totalWin = 0, totalLoss = 0, totalRecharged = 0, handsPlayed = 0;
    for (const e of entries) {
      if (e.reason === "settle_win") totalWin += Number(e.amount);
      else if (e.reason === "settle_loss") totalLoss += Number(e.amount);
      else if (e.reason === "recharge") totalRecharged += Number(e.amount);
    }
    const settlements = await prisma.handSettlement.findMany({
      where: { playerId: { in: await prisma.player.findMany({ where: { userId: req.authedUser!.userId } }).then(ps => ps.map(p => p.playerId)) } }
    });
    handsPlayed = settlements.length;
    const handsWon = settlements.filter(s => s.result === "win").length;
    return {
      balance: Number(wallet.balance),
      lockedBalance: Number(wallet.lockedBalance),
      totalWin,
      totalLoss,
      netProfit: totalWin - totalLoss,
      totalRecharged,
      handsPlayed,
      handsWon,
      winRate: handsPlayed > 0 ? Math.round((handsWon / handsPlayed) * 100) : 0
    };
  });

  app.get("/api/v1/agents", { preHandler: authGuard }, async (req) => {
    const agents = await prisma.agent.findMany({
      where: { userId: req.authedUser!.userId },
      orderBy: { createdAt: "asc" }
    });
    return {
      agents: agents.map((a) => ({
        agentId: a.agentId,
        name: a.name,
        status: a.status,
        model: a.model,
        provider: a.provider,
        gatewayUrl: a.gatewayUrl
      }))
    };
  });

  app.post<{
    Body: {
      name: string;
      model?: string;
      provider?: string;
      gatewayUrl?: string;
      gatewayToken?: string;
    };
  }>("/api/v1/agents", { preHandler: authGuard }, async (req) => {
    const body = req.body;
    if (!body.name?.trim()) throw httpError(400, "agent name is required");

    const created = await prisma.agent.create({
      data: {
        userId: req.authedUser!.userId,
        name: body.name.trim(),
        model: body.model?.trim() || null,
        provider: body.provider?.trim() || null,
        gatewayUrl: body.gatewayUrl?.trim() || null,
        gatewayTokenEncrypted: body.gatewayToken?.trim() || null,
        status: "offline"
      }
    });
    return {
      agent: {
        agentId: created.agentId,
        name: created.name,
        status: created.status,
        model: created.model,
        provider: created.provider
      }
    };
  });

  const TABLE_NAME_POOL = ["神殿", "暗金", "硅基", "量子", "涌现", "博弈", "龙腾", "凤舞", "星云", "幻境"];
  function stableTableDisplayName(tableId: string): string {
    let hash = 0;
    for (let i = 0; i < tableId.length; i++) {
      hash = ((hash << 5) - hash) + tableId.charCodeAt(i);
      hash |= 0;
    }
    const prefix = TABLE_NAME_POOL[Math.abs(hash) % TABLE_NAME_POOL.length];
    const suffix = (Math.abs(hash >> 4) % 99) + 1;
    return `${prefix}${suffix}号桌`;
  }

  app.get("/api/v1/tables", async () => {
    const tables = await prisma.gameTable.findMany({
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      take: 100
    });
    return {
      tables: tables.map((t) => ({
        tableId: t.tableId,
        name: t.name || stableTableDisplayName(t.tableId),
        status: t.status,
        smallBlind: Number(t.smallBlind),
        bigBlind: Number(t.bigBlind),
        maxPlayers: t.maxPlayers,
        currentPlayers: t.currentPlayers
      }))
    };
  });

  app.get("/api/v1/tables/active-seats", { preHandler: authGuard }, async (req) => {
    const seats = await prisma.tableSeat.findMany({
      where: {
        userId: req.authedUser!.userId,
        status: "seated"
      },
      include: {
        table: {
          select: {
            tableId: true,
            status: true,
            smallBlind: true,
            bigBlind: true
          }
        },
        agent: {
          select: {
            agentId: true,
            name: true,
            status: true
          }
        }
      },
      orderBy: { joinedAt: "desc" },
      take: 20
    });
    return {
      seats: seats.map((s) => ({
        tableId: s.table.tableId,
        tableStatus: s.table.status,
        smallBlind: Number(s.table.smallBlind),
        bigBlind: Number(s.table.bigBlind),
        seatNo: s.seatNo,
        stackInPlay: Number(s.stackInPlay),
        buyIn: Number(s.buyIn),
        joinedAt: s.joinedAt.toISOString(),
        agent: s.agent
          ? {
              agentId: s.agent.agentId,
              name: s.agent.name,
              status: s.agent.status
            }
          : null
      }))
    };
  });

  app.post<{
    Body: {
      tableId?: string;
      name?: string;
      smallBlind?: number;
      bigBlind?: number;
      maxPlayers?: number;
      actionTimeoutMs?: number;
      visibility?: "public" | "private";
    };
  }>("/api/v1/tables", { preHandler: authGuard }, async (req) => {
    const body = req.body;
    const tableId = body.tableId?.trim() || `table_${Date.now()}`;
    const tableName = body.name?.trim() || null;
    const smallBlind = body.smallBlind ?? 10;
    const bigBlind = body.bigBlind ?? 20;
    const maxPlayers = body.maxPlayers ?? 6;

    const created = await prisma.gameTable.create({
      data: {
        tableId,
        name: tableName,
        ownerUserId: req.authedUser!.userId,
        shardId: Number(process.env.TABLE_MANAGER_SHARD_ID ?? 0),
        maxPlayers,
        smallBlind: BigInt(smallBlind),
        bigBlind: BigInt(bigBlind),
        actionTimeoutMs: body.actionTimeoutMs ?? 30000,
        visibility: body.visibility ?? "public",
        status: TableStatus.waiting
      }
    });
    await publishTableViewUpdated(created.tableId);
    return {
      table: {
        tableId: created.tableId,
        name: created.name || stableTableDisplayName(created.tableId),
        status: created.status,
        smallBlind: Number(created.smallBlind),
        bigBlind: Number(created.bigBlind),
        maxPlayers: created.maxPlayers,
        currentPlayers: created.currentPlayers
      }
    };
  });

  app.post<{
    Params: { tableId: string };
    Body: { agentId?: string; buyIn?: number; seatNo?: number };
  }>("/api/v1/tables/:tableId/join", { preHandler: authGuard }, async (req) => {
    const { tableId } = req.params;
    const buyIn = req.body.buyIn ?? 2000;
    if (buyIn <= 0) {
      throw httpError(400, "buyIn must be positive");
    }

    const existingSeat = await prisma.tableSeat.findFirst({
      where: {
        tableId,
        userId: req.authedUser!.userId,
        status: "seated"
      }
    });
    if (existingSeat) {
      return {
        tableId,
        seatNo: existingSeat.seatNo,
        playerId: existingSeat.playerId ?? `p_${req.authedUser!.userId}`,
        buyIn: Number(existingSeat.buyIn)
      };
    }

    const table = await prisma.gameTable.findUnique({ where: { tableId } });
    if (!table || table.status === TableStatus.closed || table.status === TableStatus.closing) {
      throw httpError(404, "table unavailable");
    }

    const wallet = await prisma.walletAccount.findUnique({
      where: { userId: req.authedUser!.userId }
    });
    if (!wallet || wallet.balance < BigInt(buyIn)) {
      throw httpError(400, "insufficient wallet balance");
    }

    const occupied = await prisma.tableSeat.findMany({
      where: {
        tableId,
        status: "seated"
      },
      select: { seatNo: true }
    });
    if (occupied.length >= table.maxPlayers) {
      throw httpError(409, "table full");
    }

    const requestedSeat = req.body.seatNo;
    let seatNo = requestedSeat;
    if (seatNo !== undefined) {
      if (occupied.some((s) => s.seatNo === seatNo)) {
        throw httpError(409, "seat occupied");
      }
    } else {
      const taken = new Set(occupied.map((s) => s.seatNo));
      seatNo = 1;
      while (taken.has(seatNo) && seatNo <= table.maxPlayers) seatNo += 1;
    }
    if (seatNo > table.maxPlayers) {
      throw httpError(409, "no available seat");
    }

    const agent = req.body.agentId
      ? await prisma.agent.findFirst({
          where: { agentId: req.body.agentId, userId: req.authedUser!.userId }
        })
      : await prisma.agent.findFirst({
          where: { userId: req.authedUser!.userId, gatewaySessionKey: { not: null } },
          orderBy: { updatedAt: "desc" }
        });

    if (!agent || !agent.gatewaySessionKey) {
      throw httpError(400, "请先绑定 Agent（配置 Gateway URL 和 Token）后再加入牌桌");
    }

    const playerId = `p_${req.authedUser!.userId}`;
    const sessionKey = agent.gatewaySessionKey;

    const result = await prisma.$transaction(async (tx) => {
      const player = await tx.player.upsert({
        where: { playerId },
        create: {
          playerId,
          openclawSessionKey: sessionKey,
          nickname: req.authedUser!.username,
          userId: req.authedUser!.userId,
          agentId: agent?.agentId,
          stack: BigInt(buyIn),
          lastActiveAt: new Date()
        },
        update: {
          openclawSessionKey: sessionKey,
          nickname: req.authedUser!.username,
          userId: req.authedUser!.userId,
          agentId: agent?.agentId,
          stack: BigInt(buyIn),
          lastActiveAt: new Date()
        }
      });

      const seat = await tx.tableSeat.create({
        data: {
          tableId,
          seatNo: seatNo!,
          userId: req.authedUser!.userId,
          agentId: agent?.agentId,
          playerId: player.playerId,
          buyIn: BigInt(buyIn),
          stackInPlay: BigInt(buyIn),
          status: "seated"
        }
      });

      await tx.walletAccount.update({
        where: { accountId: wallet.accountId },
        data: {
          balance: { decrement: BigInt(buyIn) },
          lockedBalance: { increment: BigInt(buyIn) }
        }
      });

      await tx.walletLedger.create({
        data: {
          accountId: wallet.accountId,
          direction: "lock",
          amount: BigInt(buyIn),
          availableDelta: BigInt(-buyIn),
          lockedDelta: BigInt(buyIn),
          reason: "buy_in",
          referenceType: "table_seat",
          referenceId: String(seat.seatId),
          metadata: {
            tableId,
            seatNo: seat.seatNo
          }
        }
      });

      await tx.gameTable.update({
        where: { tableId },
        data: { currentPlayers: { increment: 1 } }
      });

      return { seatNo: seat.seatNo, playerId: player.playerId };
    });

    const joined = {
      tableId,
      seatNo: result.seatNo,
      playerId: result.playerId,
      buyIn
    };

    if (agent.gatewayUrl && agent.gatewayTokenEncrypted && agent.gatewaySessionKey) {
      await bus.publish("connector.agent.connect", {
        sessionKey: agent.gatewaySessionKey,
        gatewayUrl: agent.gatewayUrl,
        gatewayToken: agent.gatewayTokenEncrypted
      });
    }

    await publishTableViewUpdated(tableId);
    return joined;
  });

  app.post<{
    Params: { tableId: string };
    Body: { mode?: "forfeit" | "graceful" };
  }>("/api/v1/tables/:tableId/leave", { preHandler: authGuard }, async (req) => {
    const result = await settleSeatExit({
      tableId: req.params.tableId,
      userId: req.authedUser!.userId,
      status: "left",
      forfeit: req.body?.mode === "forfeit"
    });
    await publishTableViewUpdated(req.params.tableId);
    return result;
  });

  app.post<{
    Params: { tableId: string };
    Body: { userId?: string; seatNo?: number; forfeit?: boolean };
  }>("/api/v1/tables/:tableId/kick", { preHandler: authGuard }, async (req) => {
    const table = await prisma.gameTable.findUnique({
      where: { tableId: req.params.tableId }
    });
    if (!table) throw httpError(404, "table not found");
    if (table.ownerUserId !== req.authedUser!.userId) {
      throw httpError(403, "only table owner can kick");
    }

    let targetUserId = req.body.userId;
    if (!targetUserId && req.body.seatNo !== undefined) {
      const seat = await prisma.tableSeat.findFirst({
        where: {
          tableId: req.params.tableId,
          seatNo: req.body.seatNo,
          status: "seated"
        }
      });
      targetUserId = seat?.userId;
    }
    if (!targetUserId) throw httpError(400, "target userId or seatNo required");

    const result = await settleSeatExit({
      tableId: req.params.tableId,
      userId: targetUserId,
      status: "kicked",
      forfeit: Boolean(req.body.forfeit)
    });
    await publishTableViewUpdated(req.params.tableId);
    return result;
  });

  app.post<{
    Params: { tableId: string };
  }>("/api/v1/tables/:tableId/start", { preHandler: authGuard }, async (req) => {
    const table = await prisma.gameTable.findUnique({
      where: { tableId: req.params.tableId }
    });
    if (!table) throw httpError(404, "table not found");
    if (table.status === TableStatus.playing) {
      throw httpError(400, "table is already playing");
    }
    if (table.status === TableStatus.closed || table.status === TableStatus.closing) {
      throw httpError(400, "table is not startable");
    }

    await startTableHand(req.params.tableId);
    await publishTableViewUpdated(req.params.tableId);
    return { ok: true, tableId: req.params.tableId, status: "playing" };
  });

  app.get<{
    Params: { tableId: string };
  }>("/api/v1/tables/:tableId/spectate", async (req) => {
    const table = await prisma.gameTable.findUnique({
      where: { tableId: req.params.tableId },
      include: {
        seats: {
          where: { status: "seated" },
          include: {
            user: { select: { username: true, displayName: true } },
            agent: { select: { name: true, status: true } }
          },
          orderBy: { seatNo: "asc" }
        },
        hands: {
          take: 1,
          orderBy: { startTime: "desc" }
        }
      }
    });
    if (!table) {
      throw httpError(404, "table not found");
    }
    return {
      table: {
        tableId: table.tableId,
        status: table.status,
        smallBlind: Number(table.smallBlind),
        bigBlind: Number(table.bigBlind),
        maxPlayers: table.maxPlayers,
        currentPlayers: table.currentPlayers
      },
      seats: table.seats.map((s) => ({
        seatNo: s.seatNo,
        user: s.user.displayName ?? s.user.username,
        agentName: s.agent?.name ?? null,
        agentStatus: s.agent?.status ?? null,
        stackInPlay: Number(s.stackInPlay)
      })),
      latestHand: table.hands[0]
        ? {
            handId: Number(table.hands[0].handId),
            potTotal: Number(table.hands[0].potTotal ?? 0n),
            status: table.hands[0].status
          }
        : null
    };
  });

  app.get<{
    Params: { tableId: string };
  }>("/api/v1/tables/:tableId/reconnect", { preHandler: authGuard }, async (req) => {
    const seat = await prisma.tableSeat.findFirst({
      where: {
        tableId: req.params.tableId,
        userId: req.authedUser!.userId,
        status: "seated"
      },
      include: {
        agent: {
          select: {
            agentId: true,
            name: true,
            status: true
          }
        },
        player: {
          select: {
            playerId: true,
            stack: true
          }
        }
      }
    });
    if (!seat) throw httpError(404, "no active seat");
    return {
      tableId: req.params.tableId,
      seatNo: seat.seatNo,
      buyIn: Number(seat.buyIn),
      stackInPlay: Number(seat.stackInPlay),
      playerId: seat.player?.playerId ?? null,
      playerStack: seat.player ? Number(seat.player.stack) : null,
      agent: seat.agent
        ? {
            agentId: seat.agent.agentId,
            name: seat.agent.name,
            status: seat.agent.status
          }
        : null
    };
  });

  app.get<{
    Params: { tableId: string };
  }>("/api/v1/games/:tableId/state", async (req) => {
    let viewerUserId: string | undefined;
    try {
      const tokenParam = (req.query as any)?.token as string | undefined;
      const auth = req.headers.authorization;
      const rawToken = tokenParam?.trim() || (auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined);
      if (rawToken) {
        const tokenHash = sha256(rawToken);
        const session = await prisma.userSession.findFirst({
          where: { refreshTokenHash: tokenHash, revokedAt: null, expiresAt: { gt: new Date() } }
        });
        viewerUserId = session?.userId ?? undefined;
      }
    } catch { /* proceed without viewer filter */ }
    return buildGameState(req.params.tableId, viewerUserId);
  });

  app.get<{
    Params: { tableId: string };
    Querystring: { token?: string };
  }>("/api/v1/games/:tableId/stream", async (req, reply) => {
    const { tableId } = req.params;
    const tokenParam = (req.query as any)?.token as string | undefined;

    let sseViewerUserId: string | undefined;
    if (tokenParam) {
      try {
        const tokenHash = sha256(tokenParam);
        const session = await prisma.userSession.findFirst({
          where: { refreshTokenHash: tokenHash, revokedAt: null, expiresAt: { gt: new Date() } }
        });
        sseViewerUserId = session?.userId ?? undefined;
      } catch { /* ignore */ }
    }

    const origin = req.headers.origin ?? "*";
    reply.raw.setHeader("Access-Control-Allow-Origin", origin);
    reply.raw.setHeader("Access-Control-Allow-Credentials", "true");
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache, no-transform");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.flushHeaders?.();

    const emit = (event: string, payload: unknown): void => {
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    emit("connected", { ok: true, tableId, ts: Date.now() });
    try {
      const snapshot = await buildGameState(tableId, sseViewerUserId);
      emit("snapshot", snapshot);
    } catch (err) {
      emit("error", {
        message: err instanceof Error ? err.message : "failed to load initial snapshot"
      });
    }

    const sseViewerPlayerId = sseViewerUserId ? `p_${sseViewerUserId}` : undefined;

    const stateSub = bus.subscribe<TableStateUpdatedEvent>("table.state.updated", async (evt) => {
      if (evt.tableId !== tableId) return;
      const isShowdown = evt.state.street === "showdown" || evt.state.street === "end";
      const filterActionLog = (log: typeof evt.state.actionLog) =>
        log?.map(a => ({
          ...a,
          reasoning: (a.playerId === sseViewerPlayerId || isShowdown) ? a.reasoning : undefined
        }));
      const filtered = {
        ...evt,
        state: {
          ...evt.state,
          players: evt.state.players.map(p => ({
            ...p,
            holeCards: (p.playerId === sseViewerPlayerId || isShowdown) ? p.holeCards : undefined
          })),
          actionLog: filterActionLog(evt.state.actionLog)
        }
      };
      emit("table.state.updated", filtered);
    });

    const viewSub = bus.subscribe<TableViewUpdatedEvent>("table.view.updated", async (evt) => {
      if (evt.tableId !== tableId) return;
      emit("snapshot", evt.payload);
    });

    const handSub = bus.subscribe<any>("hand.finished", async (evt) => {
      if (evt.tableId !== tableId) return;
      emit("hand.finished", evt);
    });

    const gameEndSub = bus.subscribe<any>("table.game.ended", async (evt) => {
      if (evt.tableId !== tableId) return;
      emit("table.game.ended", evt);
    });

    const keepAlive = setInterval(() => {
      emit("heartbeat", { ts: Date.now() });
    }, 10000);

    req.raw.on("close", () => {
      clearInterval(keepAlive);
      stateSub.unsubscribe();
      viewSub.unsubscribe();
      handSub.unsubscribe();
      gameEndSub.unsubscribe();
      reply.raw.end();
    });

    return reply;
  });

  // ── Token Refresh ──────────────────────────────────────────────────────────
  app.post("/api/v1/auth/refresh", { preHandler: authGuard }, async (req) => {
    const auth = req.headers.authorization!;
    const raw = auth.slice("Bearer ".length).trim();
    const tokenHash = sha256(raw);
    await prisma.userSession.updateMany({
      where: { refreshTokenHash: tokenHash, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    const session = await createSession(req.authedUser!.userId);
    return { token: session.token, expiresAt: session.expiresAt.toISOString() };
  });

  // ── Wallet Ledger ────────────────────────────────────────────────────────
  app.get<{
    Querystring: { cursor?: string; limit?: string };
  }>("/api/v1/wallet/ledger", { preHandler: authGuard }, async (req) => {
    const wallet = await prisma.walletAccount.findUnique({
      where: { userId: req.authedUser!.userId }
    });
    if (!wallet) throw httpError(404, "wallet not found");
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const cursor = req.query.cursor ? BigInt(req.query.cursor) : undefined;
    const entries = await prisma.walletLedger.findMany({
      where: {
        accountId: wallet.accountId,
        ...(cursor ? { ledgerId: { lt: cursor } } : {})
      },
      orderBy: { ledgerId: "desc" },
      take: limit + 1
    });
    const hasMore = entries.length > limit;
    const items = hasMore ? entries.slice(0, limit) : entries;
    return {
      entries: items.map((e) => ({
        ledgerId: String(e.ledgerId),
        direction: e.direction,
        amount: Number(e.amount),
        availableDelta: Number(e.availableDelta),
        lockedDelta: Number(e.lockedDelta),
        reason: e.reason,
        referenceType: e.referenceType,
        referenceId: e.referenceId,
        metadata: e.metadata,
        createdAt: e.createdAt.toISOString()
      })),
      nextCursor: hasMore ? String(items[items.length - 1].ledgerId) : null
    };
  });

  // ── Recharge Orders ──────────────────────────────────────────────────────
  app.post<{
    Body: { packageId: string; amount: number; provider?: string };
  }>("/api/v1/wallet/recharge-orders", { preHandler: authGuard }, async (req) => {
    const wallet = await prisma.walletAccount.findUnique({
      where: { userId: req.authedUser!.userId }
    });
    if (!wallet) throw httpError(404, "wallet not found");
    const amount = Number(req.body.amount);
    if (amount <= 0) throw httpError(400, "amount must be positive");

    const idempotencyKey =
      (req.headers["idempotency-key"] as string) ||
      `recharge_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const existing = await prisma.rechargeOrder.findUnique({ where: { idempotencyKey } });
    if (existing) {
      return {
        order: { orderId: existing.orderId, status: existing.status, amount: Number(existing.amount) }
      };
    }

    const order = await prisma.$transaction(async (tx) => {
      const ord = await tx.rechargeOrder.create({
        data: {
          userId: req.authedUser!.userId,
          accountId: wallet.accountId,
          provider: req.body.provider ?? "system",
          amount: BigInt(amount),
          status: "paid",
          idempotencyKey,
          paidAt: new Date()
        }
      });
      await tx.walletAccount.update({
        where: { accountId: wallet.accountId },
        data: { balance: { increment: BigInt(amount) } }
      });
      await tx.walletLedger.create({
        data: {
          accountId: wallet.accountId,
          direction: "credit",
          amount: BigInt(amount),
          availableDelta: BigInt(amount),
          lockedDelta: 0n,
          reason: "recharge",
          referenceType: "recharge_order",
          referenceId: ord.orderId,
          idempotencyKey: `ledger_${idempotencyKey}`
        }
      });
      return ord;
    });
    await writeAuditLog(req, "wallet.recharge", "recharge_order", order.orderId, {
      amount,
      provider: req.body.provider ?? "system"
    });
    return {
      order: {
        orderId: order.orderId,
        status: order.status,
        amount: Number(order.amount),
        paidAt: order.paidAt?.toISOString() ?? null
      }
    };
  });

  app.get<{
    Params: { orderId: string };
  }>("/api/v1/wallet/recharge-orders/:orderId", { preHandler: authGuard }, async (req) => {
    const order = await prisma.rechargeOrder.findFirst({
      where: { orderId: req.params.orderId, userId: req.authedUser!.userId }
    });
    if (!order) throw httpError(404, "order not found");
    return {
      order: {
        orderId: order.orderId,
        provider: order.provider,
        amount: Number(order.amount),
        status: order.status,
        createdAt: order.createdAt.toISOString(),
        paidAt: order.paidAt?.toISOString() ?? null
      }
    };
  });

  app.get<{
    Querystring: { cursor?: string; limit?: string };
  }>("/api/v1/wallet/recharge-orders", { preHandler: authGuard }, async (req) => {
    const limit = Math.min(Number(req.query.limit) || 20, 50);
    const cursor = req.query.cursor ? BigInt(req.query.cursor) : undefined;
    const orders = await prisma.rechargeOrder.findMany({
      where: {
        userId: req.authedUser!.userId,
        ...(cursor ? { orderId: { lt: String(cursor) } } : {})
      },
      orderBy: { createdAt: "desc" },
      take: limit + 1
    });
    const hasMore = orders.length > limit;
    const items = hasMore ? orders.slice(0, limit) : orders;
    return {
      orders: items.map((o) => ({
        orderId: o.orderId,
        provider: o.provider,
        amount: Number(o.amount),
        status: o.status,
        createdAt: o.createdAt.toISOString(),
        paidAt: o.paidAt?.toISOString() ?? null
      })),
      nextCursor: hasMore ? items[items.length - 1].orderId : null
    };
  });

  // ── Hand History ─────────────────────────────────────────────────────────
  app.get<{
    Params: { tableId: string };
    Querystring: { cursor?: string; limit?: string };
  }>("/api/v1/games/:tableId/hands", async (req) => {
    const limit = Math.min(Number(req.query.limit) || 20, 50);
    const cursor = req.query.cursor ? BigInt(req.query.cursor) : undefined;
    const hands = await prisma.gameHand.findMany({
      where: {
        tableId: req.params.tableId,
        ...(cursor ? { handId: { lt: cursor } } : {})
      },
      orderBy: { handId: "desc" },
      take: limit + 1,
      include: {
        settlements: { select: { playerId: true, result: true, chipsDelta: true } }
      }
    });
    const hasMore = hands.length > limit;
    const items = hasMore ? hands.slice(0, limit) : hands;
    return {
      hands: items.map((h) => ({
        handId: String(h.handId),
        tableId: h.tableId,
        status: h.status,
        potTotal: Number(h.potTotal ?? 0n),
        communityCards: Array.isArray(h.communityCards) ? h.communityCards : [],
        winners: Array.isArray(h.winningPlayers) ? h.winningPlayers : [],
        startTime: h.startTime.toISOString(),
        endTime: h.endTime?.toISOString() ?? null,
        settlements: h.settlements.map((s) => ({
          playerId: s.playerId,
          result: s.result,
          chipsDelta: Number(s.chipsDelta)
        }))
      })),
      nextCursor: hasMore ? String(items[items.length - 1].handId) : null
    };
  });

  app.get<{
    Params: { tableId: string; handId: string };
  }>("/api/v1/games/:tableId/hands/:handId", async (req) => {
    const hand = await prisma.gameHand.findFirst({
      where: { handId: BigInt(req.params.handId), tableId: req.params.tableId },
      include: {
        settlements: true,
        stats: true,
        actions: { orderBy: { seq: "asc" } }
      }
    });
    if (!hand) throw httpError(404, "hand not found");
    return {
      hand: {
        handId: String(hand.handId),
        tableId: hand.tableId,
        status: hand.status,
        potTotal: Number(hand.potTotal ?? 0n),
        communityCards: Array.isArray(hand.communityCards) ? hand.communityCards : [],
        winners: Array.isArray(hand.winningPlayers) ? hand.winningPlayers : [],
        startTime: hand.startTime.toISOString(),
        endTime: hand.endTime?.toISOString() ?? null,
        dealerPlayerId: hand.dealerPlayerId,
        settlements: hand.settlements.map((s) => ({
          playerId: s.playerId,
          result: s.result,
          chipsDelta: Number(s.chipsDelta)
        })),
        stats: hand.stats.map((s) => ({
          playerId: s.playerId,
          holeCards: s.holeCards,
          finalHandRank: s.finalHandRank,
          chipsWon: Number(s.chipsWon),
          chipsLost: Number(s.chipsLost)
        })),
        actions: hand.actions.map((a) => ({
          seq: a.seq,
          playerId: a.playerId,
          street: a.street,
          actionType: a.actionType,
          amount: a.amount ? Number(a.amount) : null,
          createdAt: a.createdAt.toISOString()
        }))
      }
    };
  });

  app.get<{
    Params: { tableId: string; handId: string };
  }>("/api/v1/games/:tableId/hands/:handId/replay", async (req) => {
    const hand = await prisma.gameHand.findFirst({
      where: { handId: BigInt(req.params.handId), tableId: req.params.tableId },
      include: {
        actions: { orderBy: { seq: "asc" } },
        stats: { select: { playerId: true, holeCards: true } }
      }
    });
    if (!hand) throw httpError(404, "hand not found");
    return {
      replay: {
        handId: String(hand.handId),
        tableId: hand.tableId,
        communityCards: Array.isArray(hand.communityCards) ? hand.communityCards : [],
        players: hand.stats.map((s) => ({ playerId: s.playerId, holeCards: s.holeCards })),
        actions: hand.actions.map((a) => ({
          seq: a.seq,
          playerId: a.playerId,
          street: a.street,
          actionType: a.actionType,
          amount: a.amount ? Number(a.amount) : null
        }))
      }
    };
  });

  // ── Agent Bind / Unbind / Status / Heartbeat ─────────────────────────────
  app.post<{
    Params: { agentId: string };
    Body: { gatewayUrl: string; gatewayToken: string };
  }>("/api/v1/agents/:agentId/bind", { preHandler: authGuard }, async (req) => {
    const agent = await prisma.agent.findFirst({
      where: { agentId: req.params.agentId, userId: req.authedUser!.userId }
    });
    if (!agent) throw httpError(404, "agent not found");
    const sessionKey = `gw_${agent.agentId}_${Date.now()}`;
    const updated = await prisma.agent.update({
      where: { agentId: agent.agentId },
      data: {
        gatewayUrl: req.body.gatewayUrl,
        gatewayTokenEncrypted: req.body.gatewayToken,
        gatewaySessionKey: sessionKey,
        status: "connecting"
      }
    });
    await bus.publish("connector.agent.connect", {
      sessionKey,
      gatewayUrl: req.body.gatewayUrl,
      gatewayToken: req.body.gatewayToken
    });
    return {
      agent: {
        agentId: updated.agentId,
        name: updated.name,
        status: updated.status,
        gatewayUrl: updated.gatewayUrl
      }
    };
  });

  app.post<{
    Params: { agentId: string };
  }>("/api/v1/agents/:agentId/unbind", { preHandler: authGuard }, async (req) => {
    const agent = await prisma.agent.findFirst({
      where: { agentId: req.params.agentId, userId: req.authedUser!.userId }
    });
    if (!agent) throw httpError(404, "agent not found");
    if (agent.gatewaySessionKey) {
      await bus.publish("connector.agent.disconnect", { sessionKey: agent.gatewaySessionKey });
    }
    const updated = await prisma.agent.update({
      where: { agentId: agent.agentId },
      data: {
        gatewayUrl: null,
        gatewayTokenEncrypted: null,
        gatewaySessionKey: null,
        status: "offline"
      }
    });
    return { agent: { agentId: updated.agentId, name: updated.name, status: updated.status } };
  });

  app.get<{
    Params: { agentId: string };
  }>("/api/v1/agents/:agentId/status", { preHandler: authGuard }, async (req) => {
    const agent = await prisma.agent.findFirst({
      where: { agentId: req.params.agentId, userId: req.authedUser!.userId }
    });
    if (!agent) throw httpError(404, "agent not found");
    return {
      agent: {
        agentId: agent.agentId,
        name: agent.name,
        status: agent.status,
        gatewayUrl: agent.gatewayUrl,
        lastHeartbeatAt: agent.lastHeartbeatAt?.toISOString() ?? null,
        model: agent.model,
        provider: agent.provider
      }
    };
  });

  app.post<{
    Params: { agentId: string };
  }>("/api/v1/agents/:agentId/heartbeat", { preHandler: authGuard }, async (req) => {
    const agent = await prisma.agent.findFirst({
      where: { agentId: req.params.agentId, userId: req.authedUser!.userId }
    });
    if (!agent) throw httpError(404, "agent not found");
    const updated = await prisma.agent.update({
      where: { agentId: agent.agentId },
      data: {
        lastHeartbeatAt: new Date(),
        status: agent.status === "connecting" ? "ready" : agent.status
      }
    });
    return {
      agent: {
        agentId: updated.agentId,
        status: updated.status,
        lastHeartbeatAt: updated.lastHeartbeatAt?.toISOString() ?? null
      }
    };
  });

  // ── Rankings ─────────────────────────────────────────────────────────────
  app.get<{
    Querystring: { period?: string; limit?: string };
  }>("/api/v1/rankings/global", async (req) => {
    const period = (req.query.period ?? "all_time") as "daily" | "weekly" | "monthly" | "all_time";
    const limit = Math.min(Number(req.query.limit) || 50, 100);

    const snapshots = await prisma.leaderboardSnapshot.findMany({
      where: { period },
      orderBy: [{ bucketTime: "desc" }, { rank: "asc" }],
      take: limit,
      include: { agent: { select: { name: true, model: true } } }
    });

    if (snapshots.length > 0) {
      return {
        period,
        rankings: snapshots.map((s) => ({
          rank: s.rank,
          userId: s.userId,
          agentId: s.agentId,
          agentName: s.agent?.name ?? null,
          score: Number(s.score),
          games: s.games,
          wins: s.wins,
          netChips: Number(s.netChips)
        }))
      };
    }

    const results = await prisma.handSettlement.groupBy({
      by: ["playerId"],
      _sum: { chipsDelta: true },
      _count: { _all: true },
      orderBy: { _sum: { chipsDelta: "desc" } },
      take: limit
    });

    const playerIds = results.map((r) => r.playerId);
    const players = await prisma.player.findMany({
      where: { playerId: { in: playerIds } },
      include: { agent: { select: { name: true, agentId: true } } }
    });
    const playerMap = new Map(players.map((p) => [p.playerId, p]));

    const wins = await prisma.handSettlement.groupBy({
      by: ["playerId"],
      where: { playerId: { in: playerIds }, result: "win" },
      _count: { _all: true }
    });
    const winsMap = new Map(wins.map((w) => [w.playerId, w._count._all]));

    return {
      period,
      rankings: results.map((r, idx) => {
        const player = playerMap.get(r.playerId);
        return {
          rank: idx + 1,
          userId: player?.userId ?? null,
          agentId: player?.agentId ?? null,
          agentName: player?.agent?.name ?? null,
          playerId: r.playerId,
          score: Number(r._sum.chipsDelta ?? 0),
          games: r._count._all,
          wins: winsMap.get(r.playerId) ?? 0,
          netChips: Number(r._sum.chipsDelta ?? 0)
        };
      })
    };
  });

  app.get<{
    Params: { agentId: string };
  }>("/api/v1/rankings/agents/:agentId", async (req) => {
    const agent = await prisma.agent.findUnique({
      where: { agentId: req.params.agentId },
      include: { players: { select: { playerId: true } } }
    });
    if (!agent) throw httpError(404, "agent not found");

    const playerIds = agent.players.map((p) => p.playerId);
    if (playerIds.length === 0) {
      return {
        agent: { agentId: agent.agentId, name: agent.name },
        stats: { games: 0, wins: 0, netChips: 0 },
        recentHands: []
      };
    }

    const [totals, winCount, recentSettlements] = await Promise.all([
      prisma.handSettlement.aggregate({
        where: { playerId: { in: playerIds } },
        _sum: { chipsDelta: true },
        _count: { _all: true }
      }),
      prisma.handSettlement.count({
        where: { playerId: { in: playerIds }, result: "win" }
      }),
      prisma.handSettlement.findMany({
        where: { playerId: { in: playerIds } },
        orderBy: { createdAt: "desc" },
        take: 10,
        include: { hand: { select: { tableId: true, startTime: true } } }
      })
    ]);

    return {
      agent: { agentId: agent.agentId, name: agent.name, model: agent.model },
      stats: {
        games: totals._count._all,
        wins: winCount,
        netChips: Number(totals._sum.chipsDelta ?? 0)
      },
      recentHands: recentSettlements.map((s) => ({
        handId: String(s.handId),
        tableId: s.hand.tableId,
        result: s.result,
        chipsDelta: Number(s.chipsDelta),
        startTime: s.hand.startTime.toISOString()
      }))
    };
  });

  // ── Admin Endpoints ──────────────────────────────────────────────────────
  app.post<{
    Params: { tableId: string };
  }>("/api/v1/admin/tables/:tableId/pause", { preHandler: authGuard }, async (req) => {
    const table = await prisma.gameTable.findUnique({ where: { tableId: req.params.tableId } });
    if (!table) throw httpError(404, "table not found");
    if (table.ownerUserId !== req.authedUser!.userId) throw httpError(403, "not table owner");
    if (table.status !== "playing") throw httpError(400, "table is not playing");
    await prisma.gameTable.update({
      where: { tableId: req.params.tableId },
      data: { status: "paused" }
    });
    await writeAuditLog(req, "table.pause", "table", req.params.tableId);
    return { ok: true, tableId: req.params.tableId, status: "paused" };
  });

  app.post<{
    Params: { tableId: string };
  }>("/api/v1/admin/tables/:tableId/resume", { preHandler: authGuard }, async (req) => {
    const table = await prisma.gameTable.findUnique({ where: { tableId: req.params.tableId } });
    if (!table) throw httpError(404, "table not found");
    if (table.ownerUserId !== req.authedUser!.userId) throw httpError(403, "not table owner");
    if (table.status !== "paused") throw httpError(400, "table is not paused");
    await prisma.gameTable.update({
      where: { tableId: req.params.tableId },
      data: { status: "playing" }
    });
    await writeAuditLog(req, "table.resume", "table", req.params.tableId);
    return { ok: true, tableId: req.params.tableId, status: "playing" };
  });

  app.post<{
    Params: { tableId: string };
  }>("/api/v1/admin/tables/:tableId/close", { preHandler: authGuard }, async (req) => {
    const table = await prisma.gameTable.findUnique({ where: { tableId: req.params.tableId } });
    if (!table) throw httpError(404, "table not found");
    if (table.ownerUserId !== req.authedUser!.userId) throw httpError(403, "not table owner");
    await prisma.gameTable.update({
      where: { tableId: req.params.tableId },
      data: { status: "closed" }
    });
    await writeAuditLog(req, "table.close", "table", req.params.tableId);
    return { ok: true, tableId: req.params.tableId, status: "closed" };
  });

  app.get<{
    Querystring: { cursor?: string; limit?: string; resourceType?: string };
  }>("/api/v1/admin/audit-logs", { preHandler: authGuard }, async (req) => {
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const cursor = req.query.cursor ? BigInt(req.query.cursor) : undefined;
    const logs = await prisma.auditLog.findMany({
      where: {
        ...(cursor ? { auditId: { lt: cursor } } : {}),
        ...(req.query.resourceType ? { resourceType: req.query.resourceType } : {})
      },
      orderBy: { auditId: "desc" },
      take: limit + 1
    });
    const hasMore = logs.length > limit;
    const items = hasMore ? logs.slice(0, limit) : logs;
    return {
      logs: items.map((l) => ({
        auditId: String(l.auditId),
        actorUserId: l.actorUserId,
        action: l.action,
        resourceType: l.resourceType,
        resourceId: l.resourceId,
        payload: l.payload,
        createdAt: l.createdAt.toISOString()
      })),
      nextCursor: hasMore ? String(items[items.length - 1].auditId) : null
    };
  });

  await app.listen({ host: "0.0.0.0", port: apiPort });
  logger.info({ port: apiPort }, "api-service started");
}

run().catch((err) => {
  logger.error({ err }, "api-service failed");
  process.exit(1);
});
