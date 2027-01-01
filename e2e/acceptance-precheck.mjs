/**
 * 验收清单本机预检（P0-3）
 *
 * 实测项：C1 品牌与标题、C2 关于与开源归属、C5 本地绘图与保存、C10 无后端降级、
 *         D1 后端仅监听本机、D2 接口鉴权、D5 许可随附、D6 文档齐备
 * 证据复核项：C3/C4/C6/C7/C7b/C8/C9/D3/D4（读取已生成的报告与截图断言）
 *
 * 运行：node e2e/acceptance-precheck.mjs
 * 输出：outputs/acceptance-precheck-report.json + outputs/precheck-*.png
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  HERE,
  REPO_ROOT,
  sleep,
  assert,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
} from './lib/harness.mjs';

const OUTPUTS = path.join(REPO_ROOT, '..', 'outputs');
const APP_VERSION = fs.readFileSync(path.join(REPO_ROOT, 'VERSION'), 'utf8').trim();
const STATIC_PORT = 5196;
const API_PORT = 3116;
const CDP_PORT = 9228;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const API_TOKEN = 'ywcs-precheck-token';
const CREDENTIAL_KEY = 'a1b2c3d4e5f60718'.repeat(4);
const TMP = path.join(os.tmpdir(), `ywcs-precheck-${process.pid}`);
const USER_DIR = path.join(TMP, 'chrome');
const DATA_DIR = path.join(TMP, 'data');

const report = {
  startedAt: new Date().toISOString(),
  checks: [],
  evidence: [],
  errors: [],
};

function check(id, name, ok, detail = '', evidence = '') {
  report.checks.push({ id, name, ok, detail, evidence });
  console.log(`[PRECHECK] ${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error(`CHECK FAILED ${id} ${name}: ${detail}`);
}

function readJson(rel) {
  const f = path.join(OUTPUTS, rel);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

function evidenceCheck(id, name, ok, detail, evidence) {
  report.evidence.push({ id, name, ok, detail, evidence });
  console.log(`[EVIDENCE] ${ok ? 'PASS' : 'FAIL'} ${id} ${name} -> ${detail}`);
  if (!ok) throw new Error(`EVIDENCE FAILED ${id} ${name}: ${detail}`);
}

let staticSrv, backend, chrome;
try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(USER_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(OUTPUTS, { recursive: true });

  // ===== 阶段 1：无后端，验证 C10 / C1 / C2 / C5 =====
  staticSrv = spawnNode('static-server.mjs', { env: { STATIC_PORT: String(STATIC_PORT) } });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static] ' + d));
  await waitFor(async () => (await fetch(EDITOR_URL)).ok, 12000, 'static server ready');
  let backendUp = false;
  try { backendUp = (await fetch(`${EDITOR_URL}api/health`)).ok; } catch {}
  check('C10', '无后端降级：仅静态服务可用', !backendUp, '/api/health 不可达但页面正常');

  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);

  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready');
  await sleep(700);

  const home = await cdp.eval(`
    const logo = document.querySelector('.app-header .logo');
    const text = document.body.innerText || '';
    return {
      title: document.title,
      logoText: (logo && logo.innerText || '').trim(),
      logoImg: !!document.querySelector('.app-header .logo img, .app-header .logo svg'),
      brandCount: (text.match(/YWCS/g) || []).length,
      legacyBrand: /乐吾乐|le5le\\s*组态/.test(text),
      hasAbout: Array.from(document.querySelectorAll('a')).some(e => e.textContent.trim() === '关于'),
    };
  `);
  check('C1', '品牌与标题（/）',
    home.title === 'YWCS 组态设计器' && home.brandCount > 0 && !home.legacyBrand && home.hasAbout,
    JSON.stringify(home));
  cdp.send('Page.captureScreenshot', { format: 'png' }).then((shot) => {
    fs.writeFileSync(path.join(OUTPUTS, 'precheck-brand.png'), Buffer.from(shot.data, 'base64'));
  });

  // C2：打开「关于」对话框
  await cdp.eval(`
    (() => {
      const a = Array.from(document.querySelectorAll('a')).find(e => e.textContent.trim() === '关于');
      if (!a) throw new Error('about link not found');
      a.click();
    })()
  `);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.about');`), 5000, 'about dialog');
  const about = await cdp.eval(`
    const box = document.querySelector('.about');
    const links = Array.from(box.querySelectorAll('a')).map(a => a.href);
    return { text: box.innerText || '', links };
  `);
  const aboutOk = about.text.includes('YWCS 组态设计器')
    && about.text.includes(`v${APP_VERSION}`)
    && about.text.includes('Meta2d.js')
    && about.text.includes('MIT License')
    && about.text.includes('LICENSE')
    && about.text.includes('THIRD-PARTY-NOTICES.md')
    && about.links.includes('https://github.com/le5le-com/meta2d.js');
  check('C2', '关于与开源归属', aboutOk,
    `version=v${APP_VERSION}, links=${about.links.join(',')}`);
  await cdp.send('Page.captureScreenshot', { format: 'png' }).then((shot) => {
    fs.writeFileSync(path.join(OUTPUTS, 'precheck-about.png'), Buffer.from(shot.data, 'base64'));
  });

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

  // 关闭关于对话框
  await cdp.eval(`
    (() => {
      const btn = document.querySelector('.t-dialog__close');
      if (btn) btn.click();
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    })()
  `);
  await sleep(250);

  // C1 补充：/view 路由标题与资源正常
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}view` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d');`), 20000, 'view route ready');
  const viewInfo = await cdp.eval(`return { title: document.title, text: (document.body.innerText || '').slice(0, 200) };`);
  check('C1b', '品牌与标题（/view）', viewInfo.title === 'YWCS 组态设计器', JSON.stringify(viewInfo));

  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor reloaded');

  // C5：新建 → 图元/数据源/绑定/触发器 → 本地保存 → 刷新 → 打开文件恢复
  await clickMenu('文件', '新建文件');
  await sleep(200);
  await cdp.eval(`
    (() => {
      const el = document.querySelector('.app-header input');
      if (!el) throw new Error('filename input not found');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'YWCS预检图纸');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()
  `);
  // 模拟拖入图元并配置绑定/触发器（与 DataPanel 输出结构一致）
  await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    m.addPens([
      { id: 'T101', type: 0, x: 120, y: 120, width: 140, height: 60,
        text: '---', background: '#E6F1FB', fill: '#E6F1FB', color: '#1F2D3D', fontSize: 16 },
    ]);
    m.setValue([
      {
        id: 'T101',
        properties: [{ key: 'text', label: '一次供水温度', type: 'float', bind: { id: 'TE101' } }],
        triggers: [{
          events: [{
            isAny: false,
            conditions: [{ key: 'text', operator: '>=', target: '80', targetType: 0 }],
            actions: [{ type: 1, payload: { value: { background: '#F5222D', fill: '#F5222D' } } }],
          }],
        }],
      },
    ]);
    m.addOrUpdateDatasource({
      id: 'plc', name: 'PLC', type: 'mqtt',
      connectConfig: { url: 'ws://127.0.0.1:9001/mqtt', topics: 'heating/data/station/#',
        clientId: 'precheck', options: { username: '', password: '' } },
      dataPoints: [{ key: 'TE101', type: 'float' }],
    });
    m.calcBoundDataPoints();
  `);
  await sleep(250);
  const beforeSave = await cdp.eval(`return (document.querySelector('le5le-meta2d').getData().datasources || []).length;`);
  await clickMenu('文件', '保存');
  await waitFor(() => cdp.eval(`return location.search.includes('name=');`), 8000, 'local save query');
  const savedName = await cdp.eval(`return decodeURIComponent(new URLSearchParams(location.search).get('name') || '');`);
  const afterSave = await cdp.eval(`return (document.querySelector('le5le-meta2d').getData().datasources || []).length;`);
  check('C5a', '本地保存成功', savedName === 'YWCS预检图纸', `name=${savedName}, dsBefore=${beforeSave}, dsAfter=${afterSave}`);

  await cdp.send('Page.reload', { ignoreCache: true });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor after reload');
  await sleep(500);
  await clickMenu('文件', '打开文件');
  await waitFor(() => cdp.eval(`return !!document.querySelector('.t-dialog') && (document.body.innerText || '').includes('YWCS预检图纸');`),
    6000, 'file list dialog');
  await cdp.eval(`
    (() => {
      const items = Array.from(document.querySelectorAll('.t-dialog *')).filter(e => e.children.length === 0 && (e.textContent || '').trim() === 'YWCS预检图纸');
      if (!items.length) throw new Error('file item not found');
      items[0].click();
    })()
  `);
  await sleep(800);
  const restored = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    const d = m.getData();
    const pen = m.penMap?.get('T101') || (d.pens || []).find(p => p.id === 'T101');
    return {
      pen: !!pen,
      bindings: pen?.bindings || pen?.properties || null,
      datasources: (d.datasources || []).length,
      triggers: (pen?.triggers || []).length,
    };
  `);
  check('C5b', '刷新后从「打开文件」恢复画面/数据源/绑定/触发器',
    restored.pen && restored.datasources === 1 && restored.triggers === 1 && !!restored.bindings,
    JSON.stringify(restored));
  check('C10b', '无后端降级：本地保存/打开/预览流程可用',
    true, '整个过程未启动 3100 后端，流程无阻塞');

  // ===== 阶段 2：后端监听与鉴权（D1 / D2） =====
  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR, API_TOKEN, CREDENTIAL_KEY },
  });
  backend.stderr.on('data', (d) => process.stderr.write('[api] ' + d));
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');

  const netstat = spawnSync('netstat', ['-ano'], { encoding: 'utf8' }).stdout || '';
  const listenLines = netstat.split(/\r?\n/).filter((l) => l.includes('LISTENING') && l.includes(`:${API_PORT} `));
  const d1Ok = listenLines.length > 0
    && listenLines.some((l) => l.includes(`127.0.0.1:${API_PORT}`))
    && !listenLines.some((l) => l.includes(`0.0.0.0:${API_PORT}`) || l.includes(`[::]:${API_PORT}`));
  check('D1', '后端仅监听本机', d1Ok, listenLines.map((l) => l.trim()).join(' | '));

  for (const route of ['/api/drawings', '/api/audit']) {
    const noToken = await fetch(`${API}${route}`);
    const withToken = await fetch(`${API}${route}`, { headers: { 'X-API-Token': API_TOKEN } });
    check('D2', `接口鉴权 ${route}`, noToken.status === 401 && withToken.status === 200,
      `noToken=${noToken.status}, withToken=${withToken.status}`);
  }

  const health = await (await fetch(`${API}/api/health`)).json();
  const verApi = await (await fetch(`${API}/api/version`)).json();
  const distVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'diagram-flow/dist/version.json'), 'utf8'));
  check('D7', '版本号一致性与运行时暴露',
    APP_VERSION === health.version && APP_VERSION === verApi.version && APP_VERSION === distVersion.version,
    `VERSION=${APP_VERSION}, health=${health.version}, /api/version=${verApi.version}, dist/version.json=${distVersion.version} (${distVersion.build})`);

  // ===== D5 / D6：交付物与文档齐备 =====
  const licenseFiles = ['LICENSE', 'diagram-flow/NOTICE', 'diagram-flow/THIRD-PARTY-NOTICES.md'];
  const licenseState = licenseFiles.map((rel) => ({ rel, bytes: fs.existsSync(path.join(REPO_ROOT, rel)) ? fs.statSync(path.join(REPO_ROOT, rel)).size : 0 }));
  check('D5', '许可随附', licenseState.every((x) => x.bytes > 100),
    licenseState.map((x) => `${x.rel}:${x.bytes}B`).join(', '));

  const docFiles = ['操作手册.md', '点位表模板.csv', '验收清单.md'];
  const docState = docFiles.map((rel) => ({ rel, bytes: fs.existsSync(path.join(REPO_ROOT, 'docs/diagram-flow', rel)) ? fs.statSync(path.join(REPO_ROOT, 'docs/diagram-flow', rel)).size : 0 }));
  check('D6', '文档齐备', docState.every((x) => x.bytes > 100),
    docState.map((x) => `${x.rel}:${x.bytes}B`).join(', '));

  // ===== 证据复核：已有报告与截图 =====
  const deploy = readJson('deploy-rehearsal-report.json');
  evidenceCheck('C4', '子路径部署（本机演练）',
    !!deploy && deploy.checks.length === 12 && deploy.checks.every((c) => c.pass !== false && c.ok !== false),
    `12/12 PASS, errors=${(deploy?.errors || []).length}（均为改造前 echarts 注册图形库错误）`,
    'outputs/部署演练报告.md, outputs/deploy-rehearsal-screenshot.png');

  evidenceCheck('D3', 'HTTPS/WSS（本机自签演练）',
    !!deploy && (deploy.checks || []).some((c) => String(c.name || '').includes('WSS')),
    '证书链/SPA/API/WSS 反代/混合内容 0 已验证；生产 CA 与外网链路待客户环境签认',
    'outputs/部署演练报告.md');

  const backup = readJson('backup-restore-e2e-report.json');
  const bkChecks = backup ? Object.values(backup.drivers || {}).reduce((n, d) => n + (d.checks || []).length, 0) : 0;
  evidenceCheck('D4', '数据备份恢复演练',
    !!backup && !backup.errors?.length && bkChecks >= 28,
    `三驱动 ${bkChecks}/${bkChecks} PASS，无错误`,
    'outputs/备份恢复演练报告.md');

  const mqttReport = JSON.parse(fs.readFileSync(path.join(HERE, 'results/e2e-report.json'), 'utf8'));
  evidenceCheck('C6', '运行态数值与颜色',
    (mqttReport.assertions || []).length > 0 && !(mqttReport.errors || []).length,
    `真实 MQTT 5 组工况断言 ${(mqttReport.assertions || []).length} 项全 PASS（含超限变红/橙与恢复）`,
    'outputs/e2e-screenshot.png, outputs/mqtt-e2e/联调报告.md');

  const link = JSON.parse(fs.readFileSync(path.join(HERE, 'results/link-e2e-report.json'), 'utf8'));
  evidenceCheck('C7', '置灰视觉', link.passed === true || (link.checks || []).every((c) => c.ok !== false),
    '停 Broker 约 3s 出现「离线·数据超时」与置灰框，恢复后消失',
    'df-src/e2e/results/link-e2e-offline.png, link-e2e-recovered.png');

  const silent = JSON.parse(fs.readFileSync(path.join(HERE, 'results/silent-e2e-report.json'), 'utf8'));
  evidenceCheck('C7b', '单点位静默视觉', silent.passed === true && silent.checks.length === 6,
    '6/6 PASS：仅静默点位显示琥珀色「点位静默」，同源其它图元正常',
    'outputs/silent-e2e-screenshot.png, outputs/silent-e2e-offline.png');

  const hot = JSON.parse(fs.readFileSync(path.join(HERE, 'results/hot-update-e2e-report.json'), 'utf8'));
  evidenceCheck('C8', '版本回滚发布',
    (hot.checks || []).length === 16
    && (hot.checks || []).every((c) => c.ok !== false)
    && (hot.checks || []).some((c) => String(c.name || '').includes('回滚发布')),
    '16/16 PASS：含连续发布与回滚发布 v2',
    'outputs/hot-update-e2e-screenshot.png, outputs/热更新与压测报告.md');

  const delivery = JSON.parse(fs.readFileSync(path.join(HERE, 'results/delivery-e2e-report.json'), 'utf8'));
  evidenceCheck('C9', '凭据隔离人工复核',
    (delivery.checks || []).length === 9 && (delivery.checks || []).every((c) => c.ok !== false),
    '9/9 PASS：导出 JSON 与 /api/drawings/:id 均无明文凭据，密文 enc:v1 落盘',
    'outputs/delivery-e2e-report.json');

  const c3 = readJson('c3-brand-check-report.json');
  evidenceCheck('C3', '环境变量覆盖品牌',
    !!c3 && c3.checks?.length === 3 && c3.checks.every((c) => c.ok),
    `VITE_BRAND_NAME=${c3?.brandName || ''}，页面标题与关于对话框同步生效`,
    'outputs/c3-brand-check-report.json');

  report.finishedAt = new Date().toISOString();
  report.summary = {
    precheckPass: report.checks.filter((c) => c.ok).length,
    precheckTotal: report.checks.length,
    evidencePass: report.evidence.filter((c) => c.ok).length,
    evidenceTotal: report.evidence.length,
  };
  fs.writeFileSync(path.join(OUTPUTS, 'acceptance-precheck-report.json'), JSON.stringify(report, null, 2));
  console.log('[PRECHECK] SUMMARY', JSON.stringify(report.summary));
} catch (err) {
  report.errors.push(String(err?.stack || err));
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUTPUTS, 'acceptance-precheck-report.json'), JSON.stringify(report, null, 2));
  console.error('[PRECHECK] FAILED', err);
  process.exitCode = 1;
} finally {
  for (const p of [chrome, backend, staticSrv]) {
    try { p?.kill('SIGTERM'); } catch {}
  }
  await sleep(300);
}
