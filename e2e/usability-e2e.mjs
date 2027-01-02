/**
 * 易用性增强验证（内置换热站示例 + 快捷键弹窗）
 *
 * 自包含：Aedes Broker + 静态服务 + 无头 Chrome
 * 验证：
 *   U1 文件菜单「载入换热站示例」一键载入（数据源/点位/绑定/触发器完整）
 *   U2 图元级「数据」面板能正确解析示例的绑定与多规则触发器
 *   U3 帮助→「快捷键」弹窗可打开且列出真实快捷键
 *   U4 打开文件对话框空态提供「载入换热站示例」按钮
 *   U5 示例图纸改成本地 wss/ws 地址后，真实 MQTT 推数触发数值与告警联动
 *   T1/T2 数据源「测试连接」对真实 Broker 成功、临时客户端释放、不可达地址失败
 *   T3/T4 点位表 CSV 导入（追加去重/非法值回退、覆盖模式、模板入口）
 *
 * 输出：outputs/usability-e2e-report.json + outputs/usability-e2e-screenshot.png
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  REPO_ROOT,
  sleep,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
} from './lib/harness.mjs';

const OUTPUTS = path.join(REPO_ROOT, '..', 'outputs');
const STATIC_PORT = 5197;
const CDP_PORT = 9230;
const MQTT_TCP_PORT = Number(process.env.E2E_TCP_PORT || 18836);
const MQTT_WS_PORT = Number(process.env.E2E_WS_PORT || 19006);
const MQTT_STATUS_PORT = Number(process.env.E2E_STATUS_PORT || 19106);
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const BROKER_STATUS = `http://127.0.0.1:${MQTT_STATUS_PORT}/status`;
const USER_DIR = path.join(os.tmpdir(), `ywcs-usability-${process.pid}`);
const CLIENT_ID = 'meta2d-hmi-demo';

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(id, name, ok, detail = '') {
  report.checks.push({ id, name, ok, detail });
  console.log(`[USABILITY] ${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error(`CHECK FAILED ${id} ${name}: ${detail}`);
}

let broker, staticSrv, chrome, pub;
try {
  fs.mkdirSync(OUTPUTS, { recursive: true });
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

  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready');
  await sleep(600);

  const clickMenu = async (menu, label) => {
    const opened = await cdp.eval(`return Array.from(document.querySelectorAll('a')).some(e => e.textContent.trim() === ${JSON.stringify(label)});`);
    if (!opened) {
      await cdp.eval(`
        (() => {
          const a = Array.from(document.querySelectorAll('.app-header a')).find(e => e.textContent.trim() === ${JSON.stringify(menu)});
          if (!a) throw new Error('menu not found: ' + ${JSON.stringify(menu)});
          a.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        })()
      `);
      await sleep(350);
    }
    await cdp.eval(`
      (() => {
        const a = Array.from(document.querySelectorAll('a')).find(e => e.textContent.trim() === ${JSON.stringify(label)});
        if (!a) throw new Error('menu item not found: ' + ${JSON.stringify(label)});
        a.click();
      })()
    `);
  };

  // U1：一键载入换热站示例
  await clickMenu('文件', '载入换热站示例');
  await sleep(600);
  const sample = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    const d = m.getData();
    const ids = (d.pens || []).map(p => p.id);
    const ds = d.datasources || [];
    return {
      filename: document.querySelector('.app-header input')?.value || '',
      penCount: ids.length,
      hasDevices: ['SAMPLE_TITLE', 'PUMP1', 'HEX1', 'TANK1', 'T101', 'P101', 'L101'].every(id => ids.includes(id)),
      dsCount: ds.length,
      dsType: ds[0]?.type,
      dsUrl: ds[0]?.connectConfig?.url,
      points: (ds[0]?.dataPoints || []).map(p => p.key).join(','),
      bindings: ['T101', 'P101', 'L101'].map(id => (d.pens || []).find(p => p.id === id)?.properties?.[0]?.bind?.id),
      triggers: ['T101', 'P101', 'L101'].map(id => (d.pens || []).find(p => p.id === id)?.triggers?.[0]?.events?.length),
    };
  `);
  check('U1', '文件菜单一键载入换热站示例',
    sample.filename === '换热站工艺示例' && sample.hasDevices && sample.penCount >= 15
      && sample.dsCount === 1 && sample.dsType === 'MQTT'
      && sample.points === 'TE101,PT101,LT101'
      && sample.bindings.join(',') === 'TE101,PT101,LT101'
      && sample.triggers.join(',') === '3,2,2',
    JSON.stringify(sample));

  // U2：图元级「数据」面板解析示例绑定与触发器
  await cdp.eval(`const m = document.querySelector('le5le-meta2d'); m.active([m.penMap.get('T101')]);`);
  await sleep(300);
  await cdp.eval(`
    (() => {
      const tab = Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据');
      if (!tab) throw new Error('data tab not found');
      tab.click();
    })()
  `);
  await sleep(400);
  const panel = await cdp.eval(`
    const p = document.querySelector('.data-panel');
    const text = p ? p.innerText : '';
    const cards = Array.from(document.querySelectorAll('.data-panel .bind-card'));
    return {
      exists: !!p,
      bindCards: cards.length,
      bindText: cards.map(c => c.innerText.replace(/\\s+/g, ' ').trim()).join(' | '),
      firstSelectText: cards[0]?.querySelector('.t-select')?.innerText || '',
      ruleCount: (document.querySelectorAll('.data-panel .rule-card, .data-panel .trigger-rule')).length,
      hasTriggerText: text.includes('触发器') && text.includes('添加规则'),
    };
  `);
  check('U2', '图元级数据面板解析示例绑定与多规则触发器',
    panel.exists && panel.bindCards >= 1 && panel.hasTriggerText && panel.ruleCount >= 3,
    JSON.stringify(panel));

  // U3：帮助→快捷键弹窗
  await clickMenu('帮助', '快捷键');
  await sleep(400);
  const shortcuts = await cdp.eval(`
    const dlg = Array.from(document.querySelectorAll('.t-dialog')).find(e => e.innerText.includes('文件与运行') && e.innerText.includes('编辑'));
    const text = dlg ? dlg.innerText : '';
    return {
      visible: !!dlg,
      kbdCount: dlg ? dlg.querySelectorAll('kbd').length : 0,
      hasSave: text.includes('Ctrl') && text.includes('S'),
      hasPreview: text.includes('Alt') && text.includes('Enter'),
      hasUndo: text.includes('Z'),
    };
  `);
  check('U3', '帮助→快捷键弹窗列出真实快捷键',
    shortcuts.visible && shortcuts.kbdCount >= 15 && shortcuts.hasSave && shortcuts.hasPreview && shortcuts.hasUndo,
    JSON.stringify(shortcuts));
  await cdp.eval(`
    (() => {
      const close = Array.from(document.querySelectorAll('.t-dialog__close')).pop();
      if (close) close.click();
    })()
  `);
  await sleep(300);

  // U4：打开文件对话框空态一键载入按钮
  await clickMenu('文件', '打开文件');
  await sleep(350);
  const emptyAction = await cdp.eval(`
    const tip = document.querySelector('.empty-tip');
    const btn = tip && Array.from(tip.querySelectorAll('button')).find(b => b.textContent.includes('载入换热站示例'));
    if (btn) btn.click();
    return { hasEmptyTip: !!tip, hasButton: !!btn };
  `);
  check('U4', '打开文件空态提供一键载入示例按钮',
    emptyAction.hasEmptyTip && emptyAction.hasButton, JSON.stringify(emptyAction));
  await cdp.eval(`
    (() => {
      const dlg = Array.from(document.querySelectorAll('.t-dialog')).find(e => e.querySelector('.file-list'));
      const close = dlg && dlg.querySelector('.t-dialog__close');
      if (close) close.click();
    })()
  `);
  await sleep(400);

  // U5：按真实用户路径修改示例数据源 url（触发 commit → addOrUpdateDatasource）并切运行模式
  await cdp.eval(`const m = document.querySelector('le5le-meta2d'); m.active([]); return true;`);
  await sleep(250);
  await cdp.eval(`
    (() => {
      const tab = Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据');
      if (!tab) throw new Error('file data tab not found');
      tab.click();
    })()
  `);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.ds-panel');`), 5000, 'datasource panel');
  await cdp.eval(`
    (() => {
      const el = document.querySelector('input[placeholder="wss://host:8084/mqtt"]');
      if (!el) throw new Error('mqtt url input not found');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'ws://127.0.0.1:${MQTT_WS_PORT}/mqtt');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    })()
  `);
  await sleep(300);
  // 引擎约束：非 SQL 数据源变更后需下次 open() 才重建 Worker 连接
  await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    m.setMode(0);
    m.open(JSON.parse(JSON.stringify(m.getData())));
    return true;
  `);
  await sleep(1200);
  const u5Diag = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    return {
      mode: m.options.mode,
      ds: (m.getData().datasources || []).map(d => ({ id: d.id, type: d.type, url: d.connectConfig?.url, clientId: d.connectConfig?.options?.clientId })),
      bound: m.data.boundDataPoints,
      dsInput: document.querySelector('input[placeholder="wss://host:8084/mqtt"]')?.value || '',
    };
  `);
  const brokerState = await (await fetch(BROKER_STATUS)).json();
  console.log('[USABILITY] U5 diag:', JSON.stringify({ u5Diag, brokerClients: brokerState.clients.map(([id]) => id) }));
  const connected = await waitFor(async () => {
    const s = await (await fetch(BROKER_STATUS)).json();
    return s.clients.find(([id]) => id === CLIENT_ID) || null;
  }, 15000, 'sample MQTT connection');
  check('U5a', '示例数据源建立真实 MQTT over WS 连接', !!connected, JSON.stringify(connected));

  pub = spawnNode('publisher.mjs', {
    args: ['--seq=alarm,alarmP,normal', '--interval=1800', '--loop'],
    env: { MQTT_BROKER_URL: `mqtt://127.0.0.1:${MQTT_TCP_PORT}` },
  });
  pub.stdout.on('data', (d) => process.stdout.write('[PUB] ' + d));
  pub.stderr.on('data', (d) => process.stderr.write('[PUB-ERR] ' + d));

  const readPens = () => cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    return ['T101', 'P101', 'L101'].map(id => {
      const p = m.penMap.get(id);
      return { id, text: String(p?.text), background: p?.background };
    });
  `);
  // alarm 工况：T101=96.4 且超温变红
  const alarmT = await waitFor(async () => {
    const p = await readPens();
    const t = p.find((x) => x.id === 'T101');
    return t?.text === '96.4' && t?.background === '#FF0000' ? p : null;
  }, 12000, 'sample temperature alarm linkage');
  check('U5b', '示例内置温度绑定与超温触发器联动', !!alarmT, JSON.stringify(alarmT));

  // 在告警态截屏，便于直观核对示例效果
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUTPUTS, 'usability-e2e-screenshot.png'), Buffer.from(shot.data, 'base64'));

  // alarmP 工况：P101 压力超限变红；随后 normal 恢复
  const alarmP = await waitFor(async () => {
    const p = await readPens();
    const pr = p.find((x) => x.id === 'P101');
    return pr?.background === '#FF0000' ? p : null;
  }, 12000, 'sample pressure alarm linkage');
  check('U5c', '示例内置压力绑定与告警触发器联动', !!alarmP, JSON.stringify(alarmP));

  const normal = await waitFor(async () => {
    const p = await readPens();
    const t = p.find((x) => x.id === 'T101');
    const pr = p.find((x) => x.id === 'P101');
    return t?.background === '#E6F1FB' && pr?.background === '#E6F1FB' ? p : null;
  }, 12000, 'sample normal recovery');
  check('U5d', '示例兜底分支恢复默认色', !!normal, JSON.stringify(normal));

  // T1：「测试连接」对真实 MQTT Broker 成功，并显示耗时与订阅 topic 数
  await cdp.eval(`
    (() => {
      const btn = document.querySelector('.ds-panel .test-conn-btn');
      if (!btn) throw new Error('test connection button not found');
      btn.click();
    })()
  `);
  const t1 = await waitFor(() => cdp.eval(`
    const el = document.querySelector('.ds-panel .test-conn-result.is-ok');
    return el ? el.innerText.replace(/\\s+/g, ' ').trim() : '';
  `), 12000, 'test connection success');
  check('T1', '测试连接对真实 Broker 返回成功、订阅数与耗时',
    t1.includes('成功') && t1.includes('订阅') && /\d+\s*ms/.test(t1), t1);

  // T2：探测客户端不残留（应避免与运行态连接互相踢下线）
  const noTestClient = await waitFor(async () => {
    const s = await (await fetch(BROKER_STATUS)).json();
    return s.clients.map(([id]) => id).filter((id) => id.includes('_test_')).length === 0;
  }, 5000, 'test client cleanup');
  check('T2', '测试连接临时客户端已释放', noTestClient, 'no _test_ client left');

  // T3：不可达地址返回明确失败，不影响运行态连接
  await cdp.eval(`
    (() => {
      const el = document.querySelector('input[placeholder="wss://host:8084/mqtt"]');
      if (!el) throw new Error('mqtt url input not found');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'ws://127.0.0.1:19099/mqtt');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    })()
  `);
  await sleep(200);
  await cdp.eval(`document.querySelector('.ds-panel .test-conn-btn').click()`);
  const t3 = await waitFor(() => cdp.eval(`
    const el = document.querySelector('.ds-panel .test-conn-result.is-fail');
    return el ? el.innerText.replace(/\\s+/g, ' ').trim() : '';
  `), 12000, 'test connection failure');
  check('T3', '测试连接对不可达地址返回明确失败', t3.includes('失败') && /\d+\s*ms/.test(t3), t3);
  // 恢复真实地址
  await cdp.eval(`
    (() => {
      const el = document.querySelector('input[placeholder="wss://host:8084/mqtt"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'ws://127.0.0.1:${MQTT_WS_PORT}/mqtt');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    })()
  `);
  await sleep(200);

  // T4：点位表 CSV 追加导入（表头/中文描述/重复 key/非法 key/非法类型回退）
  const csvAppend = [
    '点位,类型,名称',
    'TE101,float,一次供水温度',
    'PT101,float,一次供水压力',
    'LT101,float,补水箱液位',
    'TE101,float,重复行',
    ',float,非法空key',
    'P101_STATE,switch,循环泵运行状态',
  ].join('\n');
  const openImportDialog = async () => {
    await cdp.eval(`
      (() => {
        const btn = document.querySelector('.ds-panel .import-csv-btn');
        if (!btn) throw new Error('import csv button not found');
        btn.click();
      })()
    `);
    await waitFor(() => cdp.eval(`return !!document.querySelector('.csv-import-dialog');`), 5000, 'csv dialog');
  };
  const setCsvText = async (text) => {
    await cdp.eval(`(() => {
      const ta = document.querySelector('.csv-import-text');
      if (!ta) throw new Error('csv textarea not found');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(200);
  };
  await openImportDialog();
  await setCsvText(csvAppend);
  const csvPreview = await cdp.eval(`
    return {
      stats: document.querySelector('.csv-import-dialog .csv-stats')?.innerText.replace(/\\s+/g, ' ').trim() || '',
      hasTemplate: Array.from(document.querySelectorAll('.csv-import-dialog button')).some(b => b.innerText.includes('下载 CSV 模板')),
      hasFileInput: !!document.querySelector('.csv-import-dialog .csv-file-input'),
    };
  `);
  check('T4a', 'CSV 导入弹窗提供模板下载、文件选择与解析预览',
    csvPreview.hasTemplate && csvPreview.hasFileInput && csvPreview.stats.includes('有效点位 4')
      && csvPreview.stats.includes('表内重复 1') && csvPreview.stats.includes('非法 key 1')
      && csvPreview.stats.includes('类型回退 float 1'),
    JSON.stringify(csvPreview));
  await cdp.eval(`document.querySelector('.csv-import-confirm').click()`);
  await sleep(400);
  const appended = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    return (m.getData().datasources[0]?.dataPoints || []).map(p => ({ key: p.key, type: p.type, name: p.name }));
  `);
  check('T4b', 'CSV 追加导入写回点位表并归一化类型/去重',
    appended.length === 4 && appended.some((p) => p.key === 'P101_STATE' && p.type === 'float' && p.name === '循环泵运行状态')
      && appended.filter((p) => p.key === 'TE101').length === 1,
    JSON.stringify(appended));

  // T5：CSV 覆盖导入
  await openImportDialog();
  await cdp.eval(`
    (() => {
      const r = Array.from(document.querySelectorAll('.csv-import-mode .t-radio')).find(e => e.innerText.includes('覆盖'));
      if (!r) throw new Error('replace radio not found');
      r.click();
    })()
  `);
  await setCsvText('key,type,name\nA1,integer,温度一\nB1,bool,泵状态\n');
  await cdp.eval(`document.querySelector('.csv-import-confirm').click()`);
  await sleep(400);
  const replaced = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    return (m.getData().datasources[0]?.dataPoints || []).map(p => p.key + ':' + p.type);
  `);
  check('T5', 'CSV 覆盖模式替换整张点位表', replaced.join(',') === 'A1:integer,B1:bool', JSON.stringify(replaced));

  report.finishedAt = new Date().toISOString();
  report.summary = `ALL PASSED (${report.checks.length}/${report.checks.length})`;
  fs.writeFileSync(path.join(OUTPUTS, 'usability-e2e-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`[USABILITY] ALL PASSED (${report.checks.length}/${report.checks.length})`);
} catch (err) {
  report.errors.push(String(err && err.stack || err));
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUTPUTS, 'usability-e2e-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.error('[USABILITY] FAILED:', err);
  process.exitCode = 1;
} finally {
  for (const proc of [pub, chrome, staticSrv, broker]) {
    try { proc && proc.kill && proc.kill('SIGTERM'); } catch {}
  }
}
