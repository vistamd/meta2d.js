/**
 * 换热站遥测 MQTT 模拟器（真实 mqtt.js 客户端 -> broker TCP 1883）
 *
 * 用法：
 *   node publisher.mjs --seq=normal,alarm,warn,normal --interval=2000 --repeat=1
 *   node publisher.mjs --loop --interval=1500
 *   node publisher.mjs --once=alarm
 *
 * 工况定义（对应 DataPanel.vue 多条件触发器）：
 *   normal: TE101=60.2, PT101=0.10  -> 兜底恢复（#E6F1FB）
 *   warn  : TE101=85.4, PT101=0.10  -> 规则2（#FFB347）
 *   alarm : TE101=96.4, PT101=0.10  -> 规则1 条件A（#FF0000）
 *   alarmP: TE101=70.0, PT101=0.30  -> 规则1 条件B（OR，#FF0000）
 */
import mqtt from 'mqtt';

const BROKER = process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1883';
const TOPIC = process.env.MQTT_TELEMETRY_TOPIC || 'heating/data/station/telemetry';

const SCENARIOS = {
  normal: { TE101: 60.2, PT101: 0.10, LT101: 58, P101RUN: 1, P102RUN: 0 },
  warn:   { TE101: 85.4, PT101: 0.10, LT101: 64, P101RUN: 1, P102RUN: 0 },
  alarm:  { TE101: 96.4, PT101: 0.10, LT101: 71, P101RUN: 1, P102RUN: 1 },
  alarmP: { TE101: 70.0, PT101: 0.30, LT101: 69, P101RUN: 1, P102RUN: 1 },
};

const args = Object.fromEntries(process.argv.slice(2).map((s) => {
  const [k, ...v] = s.replace(/^--/, '').split('=');
  return [k, v.join('=') || '1'];
}));

const seq = args.once
  ? [args.once]
  : (args.seq || 'normal,warn,alarm,alarmP,normal').split(',').map((s) => s.trim()).filter(Boolean);
const interval = Number(args.interval || 2000);
const loop = args.loop === '1' || args.loop === 'true';

const client = mqtt.connect(BROKER, {
  clientId: `telemetry-sim-${process.pid}`,
  reconnectPeriod: 1000,
  clean: true,
});

client.on('connect', () => {
  console.log(`[PUB-CONNECT] ${BROKER} -> ${TOPIC}`);
  let idx = 0;
  const publishNext = () => {
    const name = seq[idx % seq.length];
    const payload = SCENARIOS[name];
    if (!payload) {
      console.error(`[PUB-ERROR] unknown scenario: ${name}`);
      client.end();
      process.exit(1);
    }
    const text = JSON.stringify({ ...payload, ts: Date.now(), scenario: name });
    client.publish(TOPIC, text, { qos: 0 }, (err) => {
      if (err) console.error('[PUB-ERROR]', err.message);
      else console.log(`[PUB] ${name} ${text}`);
    });
    idx++;
    if (!loop && idx >= seq.length) {
      setTimeout(() => { client.end(true); process.exit(0); }, 300);
      return;
    }
    setTimeout(publishNext, interval);
  };
  publishNext();
});

client.on('error', (err) => console.error('[PUB-ERROR]', err.message));
