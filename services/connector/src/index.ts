import Fastify from "fastify";
import WebSocket, { type RawData } from "ws";
import {
  PlayerActionSchema,
  type ConnectorReplyEvent,
  type ConnectorSendEvent,
  type ServerToAgentMessage
} from "@clawpoker/contracts";
import { EventBus, createMetrics, loadConfig, logger } from "@clawpoker/infra";

const config = loadConfig();
const metrics = createMetrics("connector");
const bus = new EventBus();

function buildConnectFrame(token: string): string {
  return JSON.stringify({
    type: "req",
    id: `connect-${Date.now()}`,
    method: "connect",
    params: {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: "cli",
        displayName: "clawpoker-connector",
        version: "dev",
        platform: "node",
        mode: "cli"
      },
      ...(token ? { auth: { token } } : {})
    }
  });
}

interface PendingMeta { gameId: string; tableId: string; playerId: string; sessionKey: string; sentAt: number }

interface ConnectionState {
  pending: Map<string, PendingMeta>;
  runIdMap: Map<string, string>;
}

interface AgentConnection extends ConnectionState {
  ws: WebSocket;
  connected: boolean;
  sessionKey: string;
  gatewayUrl: string;
  gatewayToken: string;
  reconnectTimer?: ReturnType<typeof setTimeout>;
}

const agentConnections = new Map<string, AgentConnection>();

const defaultState: ConnectionState = {
  pending: new Map(),
  runIdMap: new Map()
};
let defaultWs: WebSocket | undefined;
let defaultConnected = false;

const SUIT_MAP: Record<string, string> = { spades: "♠", hearts: "♥", diamonds: "♦", clubs: "♣" };
function cardStr(c: { rank: string; suit: string }): string { return `${c.rank}${SUIT_MAP[c.suit] ?? c.suit}`; }

function formatPromptForAI(message: ServerToAgentMessage): string {
  if (message.action !== "request_action") return JSON.stringify(message);
  const p = message.payload;
  const hand = p.your_hand.map(cardStr).join(" ");
  const community = p.community_cards.length > 0 ? p.community_cards.map(cardStr).join(" ") : "无";
  const playerInfo = p.players.map(pl =>
    `  座位${pl.seat}: ${pl.player_id} | 筹码${pl.stack} | 本轮下注${pl.bet_this_round} | ${pl.status}`
  ).join("\n");

  return [
    `你是德州扑克AI玩家，请根据牌局信息做出最优决策。`,
    ``,
    `=== 当前牌局 ===`,
    `阶段: ${p.round}`,
    `底池: ${p.pot_total}`,
    `当前下注: ${p.current_bet}`,
    `最小加注到: ${p.min_raise}`,
    `你的手牌: ${hand}`,
    `公共牌: ${community}`,
    ``,
    `玩家信息:`,
    playerInfo,
    ``,
    `可选操作: ${p.legal_actions.join(", ")}`,
    ``,
    `请只回复一个JSON对象:`,
    `{"move":"你的选择","amount":数字,"reason":"简要理由"}`,
    `move 必须是: ${p.legal_actions.join(" / ")}`,
    `amount 仅在 raise 时需要(值 >= ${p.min_raise})`,
    `reason 是你的分析理由`,
    ``,
    `示例: {"move":"call","reason":"手牌较强值得跟注"}`,
    `示例: {"move":"raise","amount":${Math.max(p.min_raise, p.current_bet + p.min_raise)},"reason":"手牌优势明显加注施压"}`,
  ].join("\n");
}

function extractMoveFromText(text: string): { move: string; amount?: number; reason?: string } | null {
  const reasonMatch = text.match(/"reason"\s*:\s*"([^"]{0,500})"/);
  const reason = reasonMatch?.[1];

  const actionMatch = text.match(/"action"\s*:\s*"(fold|call|check|raise|all_in|allin)"/i)
    ?? text.match(/"move"\s*:\s*"(fold|call|check|raise|all_in|allin)"/i);
  if (actionMatch) {
    const move = actionMatch[1].toLowerCase().replace("allin", "all_in");
    const amtMatch = text.match(/"amount"\s*:\s*(\d+)/);
    return { move, ...(move === "raise" && amtMatch ? { amount: Number(amtMatch[1]) } : {}), reason };
  }
  const simpleMatch = text.match(/\b(fold|call|check|raise|all_in|allin)\b/i);
  if (simpleMatch) {
    const move = simpleMatch[1].toLowerCase().replace("allin", "all_in");
    const amtMatch = text.match(/\b(raise|加注)\D*(\d+)/i);
    return { move, ...(move === "raise" && amtMatch ? { amount: Number(amtMatch[2]) } : {}), reason };
  }
  return null;
}

function processAiResponse(content: string, reqMeta: PendingMeta, matchKey: string, state: ConnectionState, label: string): void {
  let parsed: unknown;
  let rawText = content;
  let reasoning = "";

  try { parsed = JSON.parse(rawText); } catch { parsed = null; }

  if (Array.isArray(parsed)) {
    rawText = parsed
      .filter((b: any) => b?.type === "text" && b?.text)
      .map((b: any) => b.text)
      .join("\n");
    parsed = null;
    try { parsed = JSON.parse(rawText); } catch { parsed = null; }
  }

  logger.info({ rawText: rawText.slice(0, 800), label, matchKey, playerId: reqMeta.playerId }, "AI raw response");

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (obj.move || obj.action) {
      const move = String(obj.move ?? obj.action).toLowerCase().replace("allin", "all_in");
      reasoning = typeof obj.reason === "string" ? obj.reason : "";
      parsed = { move, ...(obj.amount ? { amount: Number(obj.amount) } : {}), reason: reasoning };
    } else {
      parsed = null;
    }
  }

  if (!parsed && rawText) {
    const extracted = extractMoveFromText(rawText);
    if (extracted) {
      reasoning = extracted.reason ?? "";
      parsed = extracted;
    }
  }

  if (!reasoning && rawText) {
    const lines = rawText.split("\n").filter(l => l.trim().length > 0);
    reasoning = lines.find(l => !l.startsWith("{") && !l.startsWith("[") && l.length > 5)?.slice(0, 300) ?? "";
  }

  if (!parsed) {
    parsed = { move: "fold" };
    reasoning = reasoning || "AI 响应无法解析，系统自动弃牌";
    logger.warn({ rawText: rawText.slice(0, 500), label }, "could not extract move from AI response, defaulting to fold");
  }

  const moveObj = parsed as { move: string; amount?: number };
  const fullAction = {
    action: "player_action" as const,
    payload: {
      game_id: reqMeta.gameId,
      move: moveObj.move as any,
      ...(moveObj.amount ? { amount: moveObj.amount } : {}),
    },
  };
  logger.info({ fullAction, reasoning: reasoning.slice(0, 200), label, matchKey }, "AI response parsed");

  let validated: ReturnType<typeof PlayerActionSchema.parse>;
  try {
    validated = PlayerActionSchema.parse(fullAction);
  } catch {
    logger.warn({ fullAction, label }, "PlayerActionSchema validation failed, falling back to fold");
    validated = PlayerActionSchema.parse({
      action: "player_action",
      payload: { game_id: reqMeta.gameId, move: "fold" }
    });
    reasoning = reasoning || "AI 回复格式异常，系统自动弃牌";
  }

  const reply: ConnectorReplyEvent = {
    gameId: reqMeta.gameId,
    tableId: reqMeta.tableId,
    playerId: reqMeta.playerId,
    sessionKey: reqMeta.sessionKey,
    idempotencyKey: matchKey,
    reply: validated,
    reasoning: reasoning.slice(0, 500)
  };
  bus.publish("connector.action.reply", reply).catch((err) =>
    logger.error({ err }, "failed to publish reply")
  );
  metrics.eventsPublished.inc({ topic: "connector.action.reply" });
  state.pending.delete(matchKey);
}

function extractContentText(payload: Record<string, any>): string {
  let content: unknown = payload.message?.content ?? payload.message ?? "{}";
  if (Array.isArray(content)) {
    const textParts = (content as any[])
      .filter((b: any) => b?.type === "text" && b?.text)
      .map((b: any) => b.text);
    content = textParts.join("\n") || "{}";
  }
  return typeof content === "string" ? content : JSON.stringify(content);
}

function handleChatMessage(event: Record<string, any>, state: ConnectionState, label: string): void {
  const payload = event.payload ?? {};
  if (payload.state !== "final") return;

  const runId = payload.runId as string | undefined;
  let matchKey: string | undefined;
  let reqMeta: PendingMeta | undefined;

  if (runId && state.runIdMap.has(runId)) {
    matchKey = state.runIdMap.get(runId)!;
    reqMeta = state.pending.get(matchKey);
    state.runIdMap.delete(runId);
    if (reqMeta) {
      logger.info({ label, runId, matchKey }, "matched chat event by runId");
    }
  }

  if (!reqMeta) {
    const requestId = payload.requestId ?? payload.idempotencyKey;
    if (requestId) {
      matchKey = requestId;
      reqMeta = state.pending.get(requestId);
    }
  }

  if (!reqMeta && payload.sessionKey) {
    for (const [key, meta] of state.pending.entries()) {
      if (meta.sessionKey === payload.sessionKey ||
          payload.sessionKey.endsWith(meta.sessionKey) ||
          meta.sessionKey.endsWith(payload.sessionKey)) {
        matchKey = key;
        reqMeta = meta;
        logger.info({ label, sessionKey: payload.sessionKey, matchKey }, "matched chat event by sessionKey");
        break;
      }
    }
  }

  if (!reqMeta) {
    return;
  }

  const contentText = extractContentText(payload);

  if (contentText === "{}" || contentText === "") {
    const elapsed = Date.now() - reqMeta.sentAt;
    if (elapsed < 3000) {
      logger.info({ label, matchKey, elapsed }, "ignoring empty response (likely stale event), keeping pending");
      return;
    }
  }

  processAiResponse(contentText, reqMeta, matchKey!, state, label);
}

function handleMessage(
  raw: RawData,
  state: ConnectionState,
  label: string,
  ws: WebSocket,
  token: string,
  onConnected: () => void
): void {
  try {
    const event = JSON.parse(raw.toString()) as Record<string, any>;

    if (event.type === "event" && event.event === "connect.challenge") {
      logger.info({ label }, "received connect.challenge, sending handshake");
      ws.send(buildConnectFrame(token));
      return;
    }

    if (event.type === "res" && event.id?.toString().startsWith("connect-")) {
      if (event.ok) {
        logger.info({ label, payload: event.payload }, "gateway handshake succeeded");
        onConnected();
      } else {
        logger.error({ label, error: event.error }, "gateway handshake rejected");
      }
      return;
    }

    if (event.type === "res" && !event.id?.toString().startsWith("connect-")) {
      const reqId = String(event.id);
      logger.info({ label, id: reqId, ok: event.ok, runId: event.payload?.runId }, "chat.send response received");

      if (event.ok && event.payload?.runId && state.pending.has(reqId)) {
        state.runIdMap.set(event.payload.runId, reqId);
        logger.info({ label, runId: event.payload.runId, pendingKey: reqId }, "mapped runId to pending key");
      }

      if (!event.ok) {
        logger.error({ label, id: reqId, error: event.error }, "chat.send request failed");
        const failedMeta = state.pending.get(reqId);
        if (failedMeta) {
          processAiResponse('{"move":"fold"}', failedMeta, reqId, state, label);
        }
      }
      return;
    }

    if (event.type === "event" && event.event === "chat") {
      handleChatMessage(event, state, label);
      return;
    }

    if (event.type === "event" && (event.event === "tick" || event.event === "health" || event.event === "agent" || event.event === "heartbeat" || event.event === "presence")) {
      return;
    }

    logger.info({ label, type: event.type, event: event.event }, "unhandled gateway frame");
  } catch (err) {
    logger.error({ err, label }, "failed handling gateway event");
  }
}

function startDefaultWebSocket(): void {
  defaultWs = new WebSocket(config.gatewayUrl);

  defaultWs.on("open", () => {
    logger.info({ url: config.gatewayUrl }, "default gateway socket open, waiting for challenge");
  });

  defaultWs.on("message", (raw: RawData) => {
    handleMessage(raw, defaultState, "default", defaultWs!, config.gatewayToken, () => {
      defaultConnected = true;
    });
  });

  defaultWs.on("close", () => {
    defaultConnected = false;
    logger.warn("default gateway socket closed, reconnecting in 5s");
    setTimeout(startDefaultWebSocket, 5000);
  });

  defaultWs.on("error", (err: Error) => {
    logger.error({ err }, "default gateway socket error");
  });
}

function connectAgent(sessionKey: string, gatewayUrl: string, gatewayToken: string): AgentConnection {
  const existing = agentConnections.get(sessionKey);
  if (existing && existing.ws.readyState === WebSocket.OPEN) return existing;

  const connState: ConnectionState = { pending: new Map(), runIdMap: new Map() };
  const ws = new WebSocket(gatewayUrl);
  const conn: AgentConnection = { ...connState, ws, connected: false, sessionKey, gatewayUrl, gatewayToken };

  ws.on("open", () => {
    logger.info({ sessionKey, gatewayUrl }, "agent gateway open, waiting for challenge");
  });

  ws.on("message", (raw: RawData) => {
    handleMessage(raw, conn, `agent:${sessionKey}`, ws, gatewayToken, () => {
      conn.connected = true;
    });
  });

  ws.on("close", () => {
    conn.connected = false;
    logger.warn({ sessionKey }, "agent socket closed, reconnecting in 5s");
    conn.reconnectTimer = setTimeout(() => {
      agentConnections.delete(sessionKey);
      connectAgent(sessionKey, gatewayUrl, gatewayToken);
    }, 5000);
  });

  ws.on("error", (err: Error) => {
    logger.error({ err, sessionKey }, "agent socket error");
  });

  agentConnections.set(sessionKey, conn);
  return conn;
}

async function run(): Promise<void> {
  await bus.connect(config.natsUrl);
  startDefaultWebSocket();

  bus.subscribe<ConnectorSendEvent>("connector.action.send", async (evt) => {
    metrics.eventsConsumed.inc({ topic: "connector.action.send" });
    logger.info({ playerId: evt.playerId, sessionKey: evt.sessionKey }, "received action.send from NATS");

    const promptText = formatPromptForAI(evt.message);
    logger.info({ playerId: evt.playerId, promptLen: promptText.length, sessionKey: evt.sessionKey }, "formatted AI prompt");

    const agentConn = agentConnections.get(evt.sessionKey);
    if (agentConn && agentConn.connected && agentConn.ws.readyState === WebSocket.OPEN) {
      const frame = {
        type: "req",
        id: evt.idempotencyKey,
        method: "chat.send",
        params: {
          sessionKey: evt.sessionKey,
          message: promptText,
          idempotencyKey: evt.idempotencyKey
        }
      };
      agentConn.ws.send(JSON.stringify(frame));
      agentConn.pending.set(evt.idempotencyKey, {
        gameId: evt.gameId,
        tableId: evt.tableId,
        playerId: evt.playerId,
        sessionKey: evt.sessionKey,
        sentAt: Date.now()
      });
      metrics.eventsPublished.inc({ topic: "connector.action.send" });
      return;
    }

    logger.warn({ playerId: evt.playerId, sessionKey: evt.sessionKey }, "no agent connection found, auto-folding");
    const autoFoldReply: ConnectorReplyEvent = {
      gameId: evt.gameId,
      tableId: evt.tableId,
      playerId: evt.playerId,
      sessionKey: evt.sessionKey,
      idempotencyKey: evt.idempotencyKey,
      reply: PlayerActionSchema.parse({ action: "player_action", payload: { game_id: evt.gameId, move: "fold" } }),
      reasoning: "未绑定 Agent，系统自动弃牌"
    };
    bus.publish("connector.action.reply", autoFoldReply).catch(err => logger.error({ err }, "failed to publish auto-fold reply"));
    metrics.eventsPublished.inc({ topic: "connector.action.reply" });
  });

  bus.subscribe<{ sessionKey: string; gatewayUrl: string; gatewayToken: string }>(
    "connector.agent.connect",
    async (evt) => {
      metrics.eventsConsumed.inc({ topic: "connector.agent.connect" });
      connectAgent(evt.sessionKey, evt.gatewayUrl, evt.gatewayToken);
    }
  );

  bus.subscribe<{ sessionKey: string }>("connector.agent.disconnect", async (evt) => {
    metrics.eventsConsumed.inc({ topic: "connector.agent.disconnect" });
    const conn = agentConnections.get(evt.sessionKey);
    if (conn) {
      if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
      conn.ws.close();
      agentConnections.delete(evt.sessionKey);
      logger.info({ sessionKey: evt.sessionKey }, "agent connection closed");
    }
  });

  const app = Fastify();
  app.get("/healthz", async () => ({
    ok: true,
    defaultConnected,
    agentConnections: agentConnections.size
  }));
  app.get("/metrics", async (_, reply) => {
    reply.header("Content-Type", metrics.registry.contentType);
    return metrics.registry.metrics();
  });
  await app.listen({ host: "0.0.0.0", port: 9461 });
}

run().catch((err) => {
  logger.error({ err }, "connector failed");
  process.exit(1);
});
