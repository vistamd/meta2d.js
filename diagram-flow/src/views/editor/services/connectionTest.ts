/**
 * 数据源「测试连接」探测服务。
 *
 * 设计约束：
 * - 纯只读探测：使用当前编辑态的内存配置（含未落盘的账号/密码），不写图纸、不写凭据库、
 *   不重建运行态 Worker 连接；临时 clientId 带 `_test_` 后缀避免与运行态互相踢下线。
 * - 与 @meta2d/core 的通信驱动保持同一协议语义（MQTT over WS / WebSocket / HTTP / SSE / SQL HTTP 查询 / IOT MQTT）。
 * - 超时强制清理连接与定时器，返回英文错误码与中文说明，错误信息中的密码会被掩码。
 */
import mqtt, { type MqttClient } from 'mqtt';
import type { Datasource } from '@meta2d/core';

export interface ConnectionTestResult {
  ok: boolean;
  /** 面向用户的结论 */
  message: string;
  /** 耗时（毫秒） */
  elapsedMs: number;
  /** 附加诊断信息（状态码、订阅 topic 数等） */
  detail?: string;
}

export const DEFAULT_TEST_TIMEOUT_MS = 6000;

function maskSecrets(text: string, ds: Datasource): string {
  let out = String(text || '').slice(0, 400);
  const opts = ds.connectConfig?.options || {};
  const secrets = [opts.password, opts.username, ds.connectConfig?.password, ds.connectConfig?.apikey]
    .filter((v): v is string => typeof v === 'string' && v.length >= 2);
  for (const s of secrets) out = out.split(s).join('***');
  return out;
}

function result(okFlag: boolean, message: string, startedAt: number, detail?: string): ConnectionTestResult {
  return { ok: okFlag, message, elapsedMs: Math.max(0, Date.now() - startedAt), detail };
}

function parseHeaders(raw: unknown): Record<string, string> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const pair of raw) {
      if (Array.isArray(pair) && pair.length === 2) out[String(pair[0])] = String(pair[1]);
    }
    return out;
  }
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
}

function probeMqtt(ds: Datasource, timeoutMs: number, startedAt: number): Promise<ConnectionTestResult> {
  const cfg = ds.connectConfig || {};
  const url = String(cfg.url || '').trim();
  if (!url) return Promise.resolve(result(false, '缺少 MQTT url，请先填写 wss:// 入口', startedAt));
  if (!/^wss?:\/\//i.test(url)) {
    return Promise.resolve(
      result(false, '浏览器端 MQTT 需使用 ws:// 或 wss:// 地址（生产环境请配置 wss://）', startedAt, url),
    );
  }

  const opts: Record<string, any> = { ...(cfg.options || {}) };
  const baseClientId = String(opts.clientId || 'ywcs-hmi');
  opts.clientId = `${baseClientId}_test_${Math.random().toString(36).slice(2, 8)}`;
  opts.reconnectPeriod = 0;
  opts.connectTimeout = timeoutMs;
  opts.clean = true;
  const topics = String(cfg.topics || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return new Promise((resolve) => {
    let settled = false;
    let client: MqttClient | undefined;
    const finish = (r: ConnectionTestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client?.end(true);
      } catch {
        // 忽略关闭过程中的异常
      }
      resolve(r);
    };
    const timer = setTimeout(
      () => finish(result(false, `连接超时（>${timeoutMs} ms）`, startedAt, url)),
      timeoutMs + 250,
    );

    try {
      client = mqtt.connect(url, opts as any);
    } catch (err: any) {
      finish(result(false, `无法发起 MQTT 连接：${maskSecrets(err?.message || String(err), ds)}`, startedAt));
      return;
    }

    client.on('connect', () => {
      if (!topics.length) {
        finish(result(true, 'MQTT Broker 连接成功（未配置 topics，仅验证建连）', startedAt, url));
        return;
      }
      client?.subscribe(topics, { qos: 0 }, (err, granted) => {
        if (err) {
          finish(result(false, `连接成功但订阅失败：${maskSecrets(err.message, ds)}`, startedAt, url));
        } else {
          finish(
            result(
              true,
              `MQTT Broker 连接成功，订阅 ${granted?.length ?? topics.length} 个 topic`,
              startedAt,
              `${url} · ${topics.join(', ')}`,
            ),
          );
        }
      });
    });
    client.on('error', (err: any) => {
      finish(result(false, `MQTT 连接失败：${maskSecrets(err?.message || String(err), ds)}`, startedAt, url));
    });
  });
}

function probeWebSocket(ds: Datasource, timeoutMs: number, startedAt: number): Promise<ConnectionTestResult> {
  const cfg = ds.connectConfig || {};
  const url = String(cfg.url || '').trim();
  if (!url) return Promise.resolve(result(false, '缺少 WebSocket url', startedAt));
  if (!/^wss?:\/\//i.test(url)) {
    return Promise.resolve(result(false, 'WebSocket url 必须以 ws:// 或 wss:// 开头', startedAt));
  }
  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | undefined;
    const finish = (r: ConnectionTestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws && ws.readyState === WebSocket.OPEN) ws.close();
      } catch {
        // 忽略关闭异常
      }
      resolve(r);
    };
    const timer = setTimeout(() => finish(result(false, `连接超时（>${timeoutMs} ms）`, startedAt, url)), timeoutMs);
    try {
      const protocols = cfg.protocols
        ? String(cfg.protocols)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      ws = new WebSocket(url, protocols);
    } catch (err: any) {
      finish(result(false, `无法发起 WebSocket 连接：${maskSecrets(err?.message || String(err), ds)}`, startedAt));
      return;
    }
    ws.onopen = () => finish(result(true, 'WebSocket 握手成功', startedAt, url));
    ws.onerror = () => finish(result(false, 'WebSocket 连接失败（地址、协议或证书不可达）', startedAt, url));
  });
}

async function probeHttpLike(
  ds: Datasource,
  timeoutMs: number,
  startedAt: number,
  mode: 'HTTP' | 'SSE' | 'SQL',
): Promise<ConnectionTestResult> {
  const cfg = ds.connectConfig || {};
  const url = String(cfg.url || '').trim();
  if (!url) return Promise.resolve(result(false, `缺少 ${mode} url`, startedAt));
  if (!/^https?:\/\//i.test(url)) {
    return Promise.resolve(result(false, `${mode} url 必须以 http:// 或 https:// 开头`, startedAt));
  }
  if (mode === 'SQL' && (!cfg.db || !String(cfg.sql || '').trim())) {
    return Promise.resolve(result(false, 'SQL 配置不完整：需同时填写 url、db 与 sql', startedAt));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = parseHeaders(cfg.headers);
    const init: RequestInit = { signal: controller.signal, cache: 'no-store' };
    if (mode === 'SSE') {
      init.method = 'GET';
      headers.Accept = headers.Accept || 'text/event-stream';
    } else if (mode === 'SQL') {
      init.method = 'POST';
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      init.body = JSON.stringify({ dbId: cfg.db, sql: String(cfg.sql).trim() });
    } else {
      init.method = String(cfg.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
      if (init.method === 'POST') {
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';
        init.body = cfg.body ? (typeof cfg.body === 'string' ? cfg.body : JSON.stringify(cfg.body)) : '{}';
      }
    }
    init.headers = headers;

    const resp = await fetch(url, init);
    if (resp.status >= 400) {
      return result(false, `${mode} 请求失败：HTTP ${resp.status} ${resp.statusText}`.trim(), startedAt, url);
    }
    if (mode === 'SQL') {
      const body: any = await resp.json().catch(() => null);
      if (body && body.error) {
        return result(false, `SQL 返回错误：${maskSecrets(String(body.error), ds)}`, startedAt, url);
      }
      return result(true, `SQL 查询接口可达（HTTP ${resp.status}）`, startedAt, url);
    }
    return result(
      true,
      mode === 'SSE' ? `SSE 流入口可达（HTTP ${resp.status}）` : `HTTP 接口可达（HTTP ${resp.status}）`,
      startedAt,
      url,
    );
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    return result(
      false,
      aborted ? `请求超时（>${timeoutMs} ms）` : `${mode} 请求失败：${maskSecrets(err?.message || String(err), ds)}`,
      startedAt,
      url,
    );
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** 对指定数据源执行真实连接探测；超时与异常均转为结构化结果，不抛出。 */
export async function testDatasourceConnection(
  ds: Datasource,
  timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
): Promise<ConnectionTestResult> {
  const startedAt = Date.now();
  const type = String(ds?.type || '').toUpperCase();
  try {
    if (type === 'MQTT' || type === 'IOT') return await probeMqtt(ds, timeoutMs, startedAt);
    if (type === 'WEBSOCKET') return await probeWebSocket(ds, timeoutMs, startedAt);
    if (type === 'HTTP') return await probeHttpLike(ds, timeoutMs, startedAt, 'HTTP');
    if (type === 'SSE') return await probeHttpLike(ds, timeoutMs, startedAt, 'SSE');
    if (type === 'SQL') return await probeHttpLike(ds, timeoutMs, startedAt, 'SQL');
    return result(false, `暂不支持类型 ${ds?.type || '(空)'} 的连接探测`, startedAt);
  } catch (err: any) {
    return result(false, `连接探测异常：${maskSecrets(err?.message || String(err), ds)}`, startedAt);
  }
}
