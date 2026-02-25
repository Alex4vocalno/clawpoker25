import Fastify from "fastify";
import WebSocket, { type RawData } from "ws";
import {
  PlayerActionSchema,
  type ConnectorReplyEvent,
  type ConnectorSendEvent
} from "@clawpoker/contracts";
import { EventBus, createMetrics, loadConfig, logger } from "@clawpoker/infra";

const config = loadConfig();
const metrics = createMetrics("connector");
const bus = new EventBus();
const pending = new Map<string, { gameId: string; tableId: string; playerId: string; sessionKey: string }>();

let ws: WebSocket | undefined;
let connected = false;

function sendConnectFrame(): void {
  const req = {
    type: "req",
    id: `connect-${Date.now()}`,
    method: "connect",
    params: {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: config.clientId,
        version: "0.1.0",
        platform: process.platform,
        mode: "operator"
      },
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      auth: { token: config.gatewayToken }
    }
  };
  ws?.send(JSON.stringify(req));
}

function startWebSocket(): void {
  ws = new WebSocket(config.gatewayUrl);
  ws.on("open", () => {
    logger.info({ url: config.gatewayUrl }, "gateway socket open");
    sendConnectFrame();
  });

  ws.on("message", async (raw: RawData) => {
    try {
      const event = JSON.parse(raw.toString()) as Record<string, any>;
      if (event.type === "res" && event.ok && event.id?.toString().startsWith("connect-")) {
        connected = true;
        logger.info({ payload: event.payload }, "gateway handshake succeeded");
        return;
      }
      if (event.type === "event" && event.event === "chat") {
        const payload = event.payload ?? {};
        if (payload.state !== "final") return;
        const requestId = payload.requestId ?? payload.idempotencyKey;
        const reqMeta = pending.get(requestId);
        if (!reqMeta) return;

        const content = payload.message?.content ?? payload.message ?? "{}";
        const parsed = typeof content === "string" ? JSON.parse(content) : content;
        const validated = PlayerActionSchema.parse(parsed);

        const reply: ConnectorReplyEvent = {
          gameId: reqMeta.gameId,
          tableId: reqMeta.tableId,
          playerId: reqMeta.playerId,
          sessionKey: reqMeta.sessionKey,
          idempotencyKey: requestId,
          reply: validated
        };
        await bus.publish("connector.action.reply", reply);
        metrics.eventsPublished.inc({ topic: "connector.action.reply" });
        pending.delete(requestId);
      }
    } catch (err) {
      logger.error({ err }, "failed handling gateway event");
    }
  });

  ws.on("close", () => {
    connected = false;
    logger.warn("gateway socket closed, reconnecting");
    setTimeout(startWebSocket, 1000);
  });

  ws.on("error", (err: Error) => {
    logger.error({ err }, "gateway socket error");
  });
}

async function run(): Promise<void> {
  await bus.connect(config.natsUrl);
  startWebSocket();

  bus.subscribe<ConnectorSendEvent>("connector.action.send", async (evt) => {
    metrics.eventsConsumed.inc({ topic: "connector.action.send" });
    if (!connected || !ws || ws.readyState !== WebSocket.OPEN) {
      logger.warn("gateway not connected, action send skipped");
      return;
    }
    const frame = {
      type: "req",
      id: evt.idempotencyKey,
      method: "chat.send",
      params: {
        sessionKey: evt.sessionKey,
        message: JSON.stringify(evt.message),
        idempotencyKey: evt.idempotencyKey
      }
    };
    ws.send(JSON.stringify(frame));
    pending.set(evt.idempotencyKey, {
      gameId: evt.gameId,
      tableId: evt.tableId,
      playerId: evt.playerId,
      sessionKey: evt.sessionKey
    });
    metrics.eventsPublished.inc({ topic: "connector.action.send" });
  });

  const app = Fastify();
  app.get("/healthz", async () => ({ ok: true, connected }));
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
