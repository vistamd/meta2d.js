/**
 * diagram-flow × 真实 MQTT 端到端联调（自包含）
 *
 * 自行启动：Aedes Broker（1883/9001/9101）+ 静态服务（5190）+ 无头 Chrome（9223）
 * 流程：
 *   A. 面板 UI 新增 MQTT 数据源、改 url/topics、加点 TE101/PT101/LT101
 *   B. 写入图元绑定与多条件触发器（与 DataPanel 生成结构一致）并校验图元级「数据」面板
 *   C. 切运行模式并 open 图纸 -> 浏览器 worker 建立 MQTT over WS 连接与订阅
 *   D. 真实 mqtt.js 发布端推送 5 组换热站工况，断言图元 text/background 与端到端延迟
 *
 * 结果写入 e2e/results/e2e-report.json 与 e2e-screenshot.png
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  HERE,
  sleep,
  assert,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
  writeReport,
  saveScreenshot,
} from './lib/harness.mjs';

const CDP_PORT = 9223;
// 默认端口与文档一致；端口被占用（如本机另有 EMQX）时可用环境变量覆盖
const MQTT_TCP_PORT = Number(process.env.E2E_TCP_PORT || 1883);
const MQTT_WS_PORT = Number(process.env.E2E_WS_PORT || 9001);
const MQTT_STATUS_PORT = Number(process.env.E2E_STATUS_PORT || 9101);
const STATIC_PORT = 5190;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const BROKER_STATUS = `http://127.0.0.1:${MQTT_STATUS_PORT}/status`;
const CLIENT_ID = 'meta2d-hmi-e2e';
const USER_DIR = path.join(os.tmpdir(), `meta2d-e2e-${process.pid}`);

const report = { startedAt: new Date().toISOString(), steps: [], assertions: [], errors: [] };

let broker, staticSrv, chrome, cdp;
try {
  broker = spawnNode('broker.mjs', {
    env: {
      MQTT_TCP_PORT: String(MQTT_TCP_PORT),
      MQTT_WS_PORT: String(MQTT_WS_PORT),
      MQTT_STATUS_PORT: String(MQTT_STATUS_PORT),
    },
  });
  broker.stderr.on('data', (d) => process.stderr.write('[broker] ' + d));
  staticSrv = spawnNode('static-server.mjs', { env: { STATIC_PORT: String(STATIC_PORT) } });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static] ' + d));
  await waitFor(async () => (await fetch(BROKER_STATUS)).ok, 12000, 'broker ready');
  await waitFor(async () => (await fetch(EDITOR_URL)).ok, 12000, 'static server ready');

  chrome = launchChrome({
    port: CDP_PORT,
    userDir: USER_DIR,
    extraArgs: ['--autoplay-policy=no-user-gesture-required'],
  });
  cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.navigate', { url: EDITOR_URL });

  // 等待 meta2d 元素就绪
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'meta2d ready');
  await sleep(800);
  console.log('[E2E] editor ready');
  report.steps.push('editor ready');

  // ---- 阶段 A：通过图纸级「数据」面板配置 MQTT 数据源 ----
  await cdp.eval(`
    const tab = Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据');
    if (!tab) throw new Error('file data tab not found');
    tab.click();
  `);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.ds-panel');`), 5000, 'DatasourcePanel');
  await cdp.eval(`document.querySelector('.ds-panel .t-button').click();`);
  await waitFor(() => cdp.eval(`return document.querySelectorAll('.ds-panel .t-collapse-panel').length >= 1;`), 5000, 'datasource added');

  const setInput = (sel, value) => `
    (() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('input not found: ' + ${JSON.stringify(sel)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    })()
  `;
  await cdp.eval(setInput('input[placeholder="wss://host:8084/mqtt"]', `ws://127.0.0.1:${MQTT_WS_PORT}/mqtt`));
  await cdp.eval(setInput('input[placeholder="heating/data/station/#"]', 'heating/data/station/#'));
  // clientId 无 placeholder，按其前面 label 定位
  await cdp.eval(`
    (() => {
      const labels = Array.from(document.querySelectorAll('.ds-panel label'));
      const l = labels.find(e => e.textContent.trim() === 'clientId');
      const el = l?.parentElement?.querySelector('input');
      if (!el) throw new Error('clientId input not found');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '${CLIENT_ID}');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    })()
  `);

  // 加点 3 个并命名
  for (let i = 0; i < 3; i++) {
    await cdp.eval(`
      (() => {
        const btn = Array.from(document.querySelectorAll('.ds-panel button')).find(b => b.textContent.includes('加点'));
        btn.click();
      })()
    `);
  }
  await waitFor(() => cdp.eval(`return document.querySelectorAll('.ds-panel .pt-card').length === 3;`), 5000, '3 data points');
  for (const [i, key] of ['TE101', 'PT101', 'LT101'].entries()) {
    await cdp.eval(`
      (() => {
        const card = document.querySelectorAll('.ds-panel .pt-card')[${i}];
        const el = card.querySelector('input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '${key}');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      })()
    `);
  }
  const ds = await cdp.eval(`return JSON.parse(JSON.stringify(document.querySelector('le5le-meta2d').getData().datasources || []));`);
  console.log('[E2E] datasource from UI:', JSON.stringify(ds));
  assert(ds.length === 1 && ds[0].connectConfig.url === `ws://127.0.0.1:${MQTT_WS_PORT}/mqtt`, 'UI datasource url');
  assert(ds[0].dataPoints.map((p) => p.key).join(',') === 'TE101,PT101,LT101', 'UI dataPoints');
  report.steps.push('UI datasource configured');

  // ---- 阶段 B：图元属性绑定 + 多条件触发器（与 DataPanel 输出结构一致） ----
  await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    m.addPens([
      { id: 'T101', type: 0, x: 120, y: 120, width: 140, height: 60, text: '---', background: '#E6F1FB', fill: '#E6F1FB', color: '#1F2D3D', fontSize: 16 },
      { id: 'P101', type: 0, x: 320, y: 120, width: 140, height: 60, text: '---', background: '#E6F1FB', fill: '#E6F1FB', color: '#1F2D3D', fontSize: 16 },
      { id: 'L101', type: 0, x: 520, y: 120, width: 140, height: 60, text: '---', background: '#E6F1FB', fill: '#E6F1FB', color: '#1F2D3D', fontSize: 16 },
    ]);
    m.setValue([
      { id: 'T101', properties: [{ key: 'text', label: '一次供水温度', type: 'float', bind: { id: 'TE101' } }] },
      { id: 'P101', properties: [{ key: 'text', label: '一次供水压力', type: 'float', bind: { id: 'PT101' } }] },
      { id: 'L101', properties: [{ key: 'text', label: '补水箱液位', type: 'float', bind: { id: 'LT101' } }] },
    ]);
    m.calcBoundDataPoints();
    return true;
  `);
  // 通过 active([pen]) 选中 T101，校验图元级「数据」面板能加载绑定
  await cdp.eval(`const m = document.querySelector('le5le-meta2d'); m.active([m.penMap.get('T101')]);`);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.data-panel, .pen-data-panel') || Array.from(document.querySelectorAll('.t-tabs__nav-item')).some(e => e.textContent.trim() === '数据');`), 5000, 'pen props');
  await sleep(400);
  await cdp.eval(`
    const tab = Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据');
    tab.click();
  `);
  await sleep(400);
  // 校验修复后的面板：点击「新增触发器」默认条件 key 为绑定写入属性 key（text）
  await cdp.eval(`
    const btn = Array.from(document.querySelectorAll('.data-panel button')).find(b => b.textContent.includes('新增触发器'));
    if (!btn) throw new Error('新增触发器 button not found');
    btn.click();
  `);
  await sleep(300);
  const uiTriggerKey = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    const t = m.penMap.get('T101').triggers;
    return t?.[t.length - 1]?.events?.[0]?.conditions?.[0]?.key || '';
  `);
  console.log('[E2E] DataPanel new trigger condition key:', uiTriggerKey);
  assert(uiTriggerKey === 'text', 'DataPanel default condition key must be bound property key (text)');
  report.steps.push('DataPanel UI trigger condition key verified');

  // 写入正式多规则触发器（条件 key 为写入属性 text，与真实 MQTT 绑定路径一致）
  await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    const act = (bg, fg) => ({ type: 1, payload: { value: { background: bg, fill: bg, color: fg } } });
    m.setValue([
      {
        id: 'T101',
        triggers: [{
          events: [
            { isAny: false, conditions: [{ key: 'text', operator: '>=', target: '95', targetType: 0 }],
              actions: [act('#FF0000', '#FFFFFF')] },
            { isAny: false, conditions: [{ key: 'text', operator: '>=', target: '80', targetType: 0 }],
              actions: [act('#FFB347', '#1F2D3D')] },
            { isAny: true, conditions: [], actions: [act('#E6F1FB', '#1F2D3D')] },
          ],
        }],
      },
      {
        id: 'P101',
        triggers: [{
          events: [
            { isAny: false, conditions: [{ key: 'text', operator: '[)', target: '[0.2,0.42)', targetType: 0 }],
              actions: [act('#FF0000', '#FFFFFF')] },
            { isAny: true, conditions: [], actions: [act('#E6F1FB', '#1F2D3D')] },
          ],
        }],
      },
    ]);
    return true;
  `);
  report.steps.push('pen bindings & triggers configured');

  // ---- 阶段 C：切换运行模式并 open 图纸，建立 MQTT over WS 连接 ----
  await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    m.setMode(0);
    m.open(JSON.parse(JSON.stringify(m.getData())));
    return m.options.mode;
  `);
  const brokerClient = await waitFor(async () => {
    const r = await fetch(BROKER_STATUS);
    const s = await r.json();
    return s.clients.find(([id]) => id === CLIENT_ID);
  }, 15000, 'browser MQTT connection');
  console.log('[E2E] browser MQTT connected:', JSON.stringify(brokerClient));
  report.steps.push('MQTT over WS connected & subscribed');
  report.brokerClient = brokerClient;

  // ---- 阶段 D：真实 MQTT 发布 5 组工况并断言 ----
  const expected = [
    { scenario: 'normal', TE101: 60.2, PT101: 0.1, LT101: 58, Tbg: '#E6F1FB', Pbg: '#E6F1FB' },
    { scenario: 'warn', TE101: 85.4, PT101: 0.1, LT101: 64, Tbg: '#FFB347', Pbg: '#E6F1FB' },
    { scenario: 'alarm', TE101: 96.4, PT101: 0.1, LT101: 71, Tbg: '#FF0000', Pbg: '#E6F1FB' },
    { scenario: 'alarmP', TE101: 70.0, PT101: 0.3, LT101: 69, Tbg: '#E6F1FB', Pbg: '#FF0000' },
    { scenario: 'normal', TE101: 60.2, PT101: 0.1, LT101: 58, Tbg: '#E6F1FB', Pbg: '#E6F1FB' },
  ];
  const pub = spawnNode('publisher.mjs', {
    args: ['--seq=normal,warn,alarm,alarmP,normal', '--interval=1600'],
    env: { MQTT_BROKER_URL: `mqtt://127.0.0.1:${MQTT_TCP_PORT}` },
  });
  pub.stdout.on('data', (d) => process.stdout.write('[PUB] ' + d));
  pub.stderr.on('data', (d) => process.stderr.write('[PUB-ERR] ' + d));

  const readPens = () => cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    return ['T101','P101','L101'].map(id => {
      const p = m.penMap.get(id);
      return { id, text: p?.text, background: p?.background };
    });
  `);

  for (const exp of expected) {
    const t0 = Date.now();
    const pens = await waitFor(async () => {
      const p = await readPens();
      const t = p.find((x) => x.id === 'T101');
      const pr = p.find((x) => x.id === 'P101');
      const l = p.find((x) => x.id === 'L101');
      const ok = String(t?.text) === String(exp.TE101) && String(pr?.text) === String(exp.PT101)
        && String(l?.text) === String(exp.LT101) && t?.background === exp.Tbg && pr?.background === exp.Pbg;
      return ok ? p : null;
    }, 8000, `scenario ${exp.scenario}`);
    const matchedAt = Date.now();
    const waitMs = matchedAt - t0;
    const status = await (await fetch(BROKER_STATUS)).json();
    const pubRec = status.recent.slice().reverse().find((r) => r.payload.includes(`"scenario":"${exp.scenario}"`));
    const brokerToUiMs = pubRec ? Math.max(0, matchedAt - Date.parse(pubRec.at)) : null;
    report.assertions.push({ scenario: exp.scenario, expected: exp, actual: pens, waitMs, brokerToUiMs, ok: true });
    console.log(`[E2E] PASS ${exp.scenario} (broker->ui ${brokerToUiMs}ms) ->`, JSON.stringify(pens));
  }
  pub.kill();
  report.steps.push('5 scenarios verified via MQTT');

  // 保存运行态截图（居中并强制重绘）
  await cdp.eval(`const m = document.querySelector('le5le-meta2d'); m.fitView();`);
  await sleep(400);
  await saveScreenshot(cdp, 'e2e-screenshot.png');
  report.consoleErrors = cdp.errors;
  report.finishedAt = new Date().toISOString();
  report.ok = true;
  writeReport('e2e-report.json', report);
  console.log('[E2E] ALL PASSED, report written');
} catch (err) {
  report.ok = false;
  report.errors.push(err.stack || String(err));
  if (cdp) report.consoleErrors = cdp.errors;
  report.finishedAt = new Date().toISOString();
  writeReport('e2e-report.json', report);
  console.error('[E2E] FAILED:', err.stack || err);
  process.exitCode = 1;
} finally {
  try { chrome?.kill('SIGKILL'); } catch {}
  try { broker?.kill('SIGKILL'); } catch {}
  try { staticSrv?.kill('SIGKILL'); } catch {}
  try { fs.rmSync(USER_DIR, { recursive: true, force: true }); } catch {}
}
