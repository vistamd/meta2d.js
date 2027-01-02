/**
 * 内置「换热站工艺示例」图纸
 *
 * 与图元级「数据」面板 / 数据源面板 / 真实 MQTT 绑定链路采用完全一致的数据结构：
 * - 1 个 MQTT 数据源（TE101 / PT101 / LT101 三个点位，不含明文凭据）
 * - 3 个数值图元（T101 / P101 / L101），分别绑定写入 text 属性
 * - 多规则多条件触发器（含兜底恢复分支），与 DataPanel.vue 生成结构兼容
 *
 * 载入后修改数据源 url/topics 为现场地址，切换「运行」即可观察实时数值与告警联动。
 */
import { PenActionType, TargetType } from '@meta2d/core';

export const SAMPLE_DRAWING_NAME = '换热站工艺示例';

const setProps = (background: string, color: string) => ({
  type: PenActionType.SetProps,
  payload: { value: { background, fill: background, color } },
});

const NORMAL_BG = '#E6F1FB';
const NORMAL_FG = '#1F2D3D';
const WARN_BG = '#FFB347';
const ALARM_BG = '#FF0000';

/** 返回全新纯数据副本，避免多次载入共享引用 */
export function createHeatStationDrawing(): any {
  return {
    name: SAMPLE_DRAWING_NAME,
    version: '2.0.0',
    datasources: [
      {
        id: 'plc',
        name: 'PLC / EMQX（换热站）',
        type: 'MQTT',
        connectConfig: {
          url: 'wss://emqx-host:8084/mqtt',
          topics: 'heating/data/station/#',
          options: {
            clientId: 'meta2d-hmi-demo',
            username: '',
            password: '',
            reconnectPeriod: 1000,
          },
        },
        dataPoints: [
          { key: 'TE101', name: '一次供水温度', type: 'float' },
          { key: 'PT101', name: '一次供水压力', type: 'float' },
          { key: 'LT101', name: '补水箱液位', type: 'float' },
        ],
        enable: true,
        watchdog: { timeoutMs: 10000 },
      },
    ],
    pens: [
      // 标题与上手提示
      {
        id: 'SAMPLE_TITLE',
        type: 0,
        x: 60,
        y: 32,
        width: 760,
        height: 44,
        text: '换热站工艺示例 · 一次侧监测',
        fontSize: 22,
        fontWeight: 600,
        color: '#1F2D3D',
        background: '#F3F7FC',
        fill: '#F3F7FC',
        borderColor: '#F3F7FC',
      },
      {
        id: 'SAMPLE_TIP',
        type: 0,
        x: 60,
        y: 88,
        width: 980,
        height: 48,
        text: '上手步骤：① 在「画布 → 数据」把 MQTT url 改为实际 wss:// 地址；② 重新打开图纸并切换运行模式；③ 发布报文 heating/data/station/ 即可看到数值与告警联动。',
        fontSize: 13,
        color: '#7A5B1E',
        background: '#FFF8E6',
        fill: '#FFF8E6',
        borderColor: '#F3E2BE',
      },
      // 工艺管线与设备示意
      {
        id: 'PIPE_SUPPLY',
        type: 0,
        x: 100,
        y: 250,
        width: 460,
        height: 8,
        text: '',
        background: '#FFB347',
        fill: '#FFB347',
        borderColor: '#FFB347',
      },
      {
        id: 'PIPE_RETURN',
        type: 0,
        x: 100,
        y: 430,
        width: 460,
        height: 8,
        text: '',
        background: '#5AA9E6',
        fill: '#5AA9E6',
        borderColor: '#5AA9E6',
      },
      {
        id: 'PUMP1',
        type: 1,
        x: 130,
        y: 296,
        width: 86,
        height: 86,
        text: '循环泵',
        fontSize: 13,
        color: '#1F2D3D',
        background: '#D8F3E8',
        fill: '#D8F3E8',
        borderColor: '#8BE0C0',
      },
      {
        id: 'HEX1',
        type: 0,
        x: 268,
        y: 282,
        width: 170,
        height: 114,
        text: '板式换热器 E101',
        fontSize: 15,
        color: '#1F2D3D',
        background: '#E6F1FB',
        fill: '#E6F1FB',
        borderColor: '#9CC9EE',
      },
      {
        id: 'TANK1',
        type: 0,
        x: 480,
        y: 280,
        width: 100,
        height: 118,
        text: '补水箱',
        fontSize: 13,
        color: '#1F2D3D',
        background: '#E8F7F1',
        fill: '#E8F7F1',
        borderColor: '#8BE0C0',
      },
      {
        id: 'ZONE_LABEL',
        type: 0,
        x: 100,
        y: 185,
        width: 480,
        height: 36,
        text: '一次侧供热回路',
        fontSize: 14,
        color: '#5A6B80',
        background: 'transparent',
        fill: 'transparent',
        borderColor: 'transparent',
      },
      // 右侧实时数值卡片标题
      {
        id: 'CARD_HEADER',
        type: 0,
        x: 640,
        y: 185,
        width: 400,
        height: 36,
        text: '实时点位与告警阈值（绑定 text 属性）',
        fontSize: 14,
        color: '#5A6B80',
        background: 'transparent',
        fill: 'transparent',
        borderColor: 'transparent',
      },
      {
        id: 'LBL_T',
        type: 0,
        x: 640,
        y: 236,
        width: 160,
        height: 34,
        text: '一次供水温度 TE101',
        fontSize: 13,
        color: '#1F2D3D',
        background: '#F3F7FC',
        fill: '#F3F7FC',
        borderColor: '#F3F7FC',
      },
      {
        id: 'LBL_P',
        type: 0,
        x: 640,
        y: 336,
        width: 160,
        height: 34,
        text: '一次供水压力 PT101',
        fontSize: 13,
        color: '#1F2D3D',
        background: '#F3F7FC',
        fill: '#F3F7FC',
        borderColor: '#F3F7FC',
      },
      {
        id: 'LBL_L',
        type: 0,
        x: 640,
        y: 436,
        width: 160,
        height: 34,
        text: '补水箱液位 LT101',
        fontSize: 13,
        color: '#1F2D3D',
        background: '#F3F7FC',
        fill: '#F3F7FC',
        borderColor: '#F3F7FC',
      },
      // 绑定数据点 + 多规则触发器的数值卡片
      {
        id: 'T101',
        type: 0,
        x: 810,
        y: 226,
        width: 230,
        height: 62,
        text: '---',
        fontSize: 20,
        color: NORMAL_FG,
        background: NORMAL_BG,
        fill: NORMAL_BG,
        borderColor: '#9CC9EE',
        properties: [
          { key: 'text', label: '一次供水温度', type: 'float', bind: { id: 'TE101' } },
        ],
        triggers: [
          {
            name: '超温告警与恢复',
            events: [
              {
                isAny: false,
                conditions: [
                  { key: 'text', operator: '>=', target: '95', targetType: TargetType.Value },
                ],
                actions: [setProps(ALARM_BG, '#FFFFFF')],
              },
              {
                isAny: false,
                conditions: [
                  { key: 'text', operator: '>=', target: '80', targetType: TargetType.Value },
                ],
                actions: [setProps(WARN_BG, NORMAL_FG)],
              },
              { isAny: true, conditions: [], actions: [setProps(NORMAL_BG, NORMAL_FG)] },
            ],
          },
        ],
      },
      {
        id: 'P101',
        type: 0,
        x: 810,
        y: 326,
        width: 230,
        height: 62,
        text: '---',
        fontSize: 20,
        color: NORMAL_FG,
        background: NORMAL_BG,
        fill: NORMAL_BG,
        borderColor: '#9CC9EE',
        properties: [
          { key: 'text', label: '一次供水压力', type: 'float', bind: { id: 'PT101' } },
        ],
        triggers: [
          {
            name: '压力异常告警与恢复',
            events: [
              {
                isAny: false,
                conditions: [
                  { key: 'text', operator: '[)', target: '[0.2,0.42)', targetType: TargetType.Value },
                ],
                actions: [setProps(ALARM_BG, '#FFFFFF')],
              },
              { isAny: true, conditions: [], actions: [setProps(NORMAL_BG, NORMAL_FG)] },
            ],
          },
        ],
      },
      {
        id: 'L101',
        type: 0,
        x: 810,
        y: 426,
        width: 230,
        height: 62,
        text: '---',
        fontSize: 20,
        color: NORMAL_FG,
        background: NORMAL_BG,
        fill: NORMAL_BG,
        borderColor: '#9CC9EE',
        properties: [
          { key: 'text', label: '补水箱液位', type: 'float', bind: { id: 'LT101' } },
        ],
        triggers: [
          {
            name: '低液位告警与恢复',
            events: [
              {
                isAny: false,
                conditions: [
                  { key: 'text', operator: '<', target: '30', targetType: TargetType.Value },
                ],
                actions: [setProps(WARN_BG, NORMAL_FG)],
              },
              { isAny: true, conditions: [], actions: [setProps(NORMAL_BG, NORMAL_FG)] },
            ],
          },
        ],
      },
    ],
  };
}
