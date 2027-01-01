/**
 * 本地 MQTT Broker（Aedes）—— 用于 diagram-flow 数据绑定端到端联调
 * - TCP: 1883（遥测模拟器 / mqtt 客户端）
 * - WS : 9001/mqtt（浏览器 mqtt.js over WebSocket）
 * - HTTP GET /status：返回连接、订阅、消息统计与最近 20 条报文
 */
import aedes from 'aedes';
import net from 'net';
import http from 'http';
import { WebSocketServer, createWebSocketStream } from 'ws';

const TCP_PORT = Number(process.env.MQTT_TCP_PORT || 1883);
const WS_PORT = Number(process.env.MQTT_WS_PORT || 9001);
const STATUS_PORT = Number(process.env.MQTT_STATUS_PORT || 9101);

const AUTH_USER = process.env.AUTH_USER || '';
const AUTH_PASS = process.env.AUTH_PASS || '';
const broker = aedes(AUTH_USER ? {
  authenticate(client, username, password, callback) {
    const ok = username === AUTH_USER && password?.toString() === AUTH_PASS;
    callback(ok ? null : new Error('Bad username or password'), ok);
  },
} : undefined);
const stats = {
  startedAt: new Date().toISOString(),
  clients: new Map(), // clientId -> { protocol, connectedAt, subscriptions }
  publishes: 0,
  recent: [],
};

broker.on('error', (err) => {
  console.error('[BROKER-ERROR]', err?.stack || err);
});
broker.on('clientError', (client, err) => {
  console.error('[CLIENT-ERROR]', client?.id, err?.message || err);
});
broker.on('connectionError', (client, err) => {
  const e = err || client?.error;
  console.error('[CONN-ERROR]', e?.message || e);
});

broker.on('client', (client) => {
  const id = client.id || '(anonymous)';
  stats.clients.set(id, {
    protocol: client.protocol?.name || 'mqtt',
    connectedAt: new Date().toISOString(),
    subscriptions: [],
  });
  console.log(`[CONNECT] ${id} (${client.protocol?.name || 'mqtt'})`);
});

broker.on('clientDisconnect', (client) => {
  const id = client.id || '(anonymous)';
  stats.clients.delete(id);
  console.log(`[DISCONNECT] ${id}`);
});

broker.on('subscribe', (sub, client) => {
  const rec = stats.clients.get(client.id);
  if (rec) rec.subscriptions.push(sub.topic);
  console.log(`[SUBSCRIBE] ${client.id} -> ${sub.topic}`);
});

broker.on('unsubscribe', (sub, client) => {
  const rec = stats.clients.get(client.id);
  if (rec) rec.subscriptions = rec.subscriptions.filter((t) => t !== sub.topic);
  console.log(`[UNSUBSCRIBE] ${client.id} -> ${sub.topic}`);
});

broker.on('publish', (packet, client) => {
  if (packet.qos > 0 || !client) return;
  stats.publishes++;
  const payload = packet.payload.toString();
  stats.recent.push({
    at: new Date().toISOString(),
    topic: packet.topic,
    from: client?.id || '(internal)',
    payload: payload.length > 400 ? payload.slice(0, 400) + '...' : payload,
  });
  if (stats.recent.length > 30) stats.recent.shift();
});

// TCP listener
net.createServer(broker.handle).listen(TCP_PORT, '127.0.0.1', () => {
  console.log(`[BROKER] MQTT TCP listening on mqtt://127.0.0.1:${TCP_PORT}`);
});

// WebSocket listener (mqtt.js browser: ws://127.0.0.1:9001/mqtt)
const httpServer = http.createServer((req, res) => {
  if (req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      uptime: Date.now() - new Date(stats.startedAt).getTime(),
      clientCount: stats.clients.size,
      clients: Array.from(stats.clients.entries()),
      publishes: stats.publishes,
      recent: stats.recent.slice(-20),
    }, null, 2));
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});
const wss = new WebSocketServer({ server: httpServer, path: '/mqtt' });
wss.on('connection', (ws, req) => {
  // 不设置 encoding：必须保持 Buffer 流，否则 MQTT 二进制帧会被转码破坏
  const stream = createWebSocketStream(ws, { objectMode: false });
  broker.handle(stream);
  console.log(`[WS-UPGRADE] ${req.socket.remoteAddress} ${req.url}`);
});
httpServer.listen(WS_PORT, '127.0.0.1', () => {
  console.log(`[BROKER] MQTT WS listening on ws://127.0.0.1:${WS_PORT}/mqtt`);
  console.log(`[BROKER] HTTP status on http://127.0.0.1:${STATUS_PORT}/status`);
});

// status on separate port to keep WS path clean
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({
    clientCount: stats.clients.size,
    clients: Array.from(stats.clients.entries()),
    publishes: stats.publishes,
    recent: stats.recent.slice(-20),
  }, null, 2));
}).listen(STATUS_PORT, '127.0.0.1');
