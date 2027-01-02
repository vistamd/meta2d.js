<template>
  <div class="data-panel">
    <t-alert theme="info" class="mb-12" v-if="!hasSelection">
      {{ $t('请先选中一个图元，再配置数据绑定。') }}
    </t-alert>

    <template v-if="hasSelection">
      <div class="pen-info mb-12">
        <t-tag theme="primary" variant="light">{{ pen.id }}</t-tag>
        <span class="ml-8">{{ pen.name || pen.type || $t('未命名图元') }}</span>
        <t-tag v-if="isStateSymbol" theme="success" variant="light" class="ml-8">{{ $t('状态符号') }}</t-tag>
      </div>

      <t-alert v-if="isStateSymbol" theme="success" class="mb-12">
        {{
          $t(
            '该符号支持三态（停止/运行绿/故障红）。把数据点绑定到 symbolState 属性即可自动换图：0/关/停=停止、1/开/运=运行、2/故障=故障；也可在图元 symbolStateMap 自定义映射。'
          )
        }}
      </t-alert>

      <div class="flex between mb-8">
        <label class="title">{{ $t('属性绑定') }} ({{ bindings.length }})</label>
        <t-button size="small" theme="primary" variant="outline" @click="addBinding">
          <template #icon><add-icon /></template>{{ $t('新增绑定') }}
        </t-button>
      </div>

      <div v-if="!bindings.length" class="empty-tip">
        {{ $t('暂无绑定。点击「新增绑定」把数据点写入图元属性。') }}
      </div>

      <div v-for="(b, i) in bindings" :key="i" class="bind-card">
        <div class="bind-head">
          <span class="bind-no">#{{ i + 1 }}</span>
          <t-button size="small" theme="danger" variant="text" @click="delBinding(i)">
            {{ $t('删除') }}
          </t-button>
        </div>
        <div class="form-item mt-8">
          <label class="form-title">{{ $t('数据点 bind.id') }}</label>
          <t-select
            v-model="b.bind.id"
            :options="pointOptions"
            :placeholder="$t('选择数据点')"
            filterable
            @change="commit"
          />
          <div class="hint" v-if="!pointOptions.length">
            {{ $t('无可用数据点，请先在「画布 → 数据源」中添加。') }}
          </div>
        </div>
        <div class="form-row-3 mt-8">
          <div class="form-item">
            <label class="form-title">{{ $t('写入属性 key') }}</label>
            <t-select v-model="b.key" @change="onKeyChange(b)">
              <t-option v-for="k in PROP_KEYS" :key="k" :value="k" :label="k" />
            </t-select>
          </div>
          <div class="form-item">
            <label class="form-title">type</label>
            <t-select v-model="b.type" @change="commit">
              <t-option v-for="t in VALUE_TYPES" :key="t" :value="t" :label="t" />
            </t-select>
          </div>
          <div class="form-item">
            <label class="form-title">label</label>
            <t-input v-model="b.label" @change="commit" />
          </div>
        </div>
        <div class="form-row-2 mt-8">
          <div class="form-item">
            <label class="form-title">mock {{ $t('(可选)') }}</label>
            <t-input v-model="b.mock" placeholder="如 20-30.00 / true" @change="commit" />
          </div>
          <div class="form-item">
            <label class="form-title">{{ $t('启用模拟') }}</label>
            <t-switch v-model="b.enableMock" @change="commit" />
          </div>
        </div>
      </div>

      <div class="tip mt-12">
        {{ $t('收到数据后，引擎把值写入图元对应属性（最终走 setValue）。') }}
        {{ $t('运行时改过绑定需调用 calcBoundDataPoints() 重建映射，本面板已自动处理。') }}
      </div>

      <t-divider />
      <div class="sub-title">{{ $t('触发器 triggers') }} <span class="desc">{{ $t('(数据变化时按规则顺序判定，首条命中即执行)') }}</span></div>
      <div v-if="!triggers.length" class="empty-tip mt-8">
        {{ $t('暂无触发器。') }}
      </div>
      <div v-for="(tr, i) in triggers" :key="'t' + i" class="bind-card mt-8">
        <div class="bind-head">
          <span class="bind-no">#{{ i + 1 }} {{ $t('触发器') }}</span>
          <t-button size="small" theme="danger" variant="text" @click="delTrigger(i)">
            {{ $t('删除') }}
          </t-button>
        </div>
        <div class="form-item mt-8">
          <label class="form-title">{{ $t('名称（可选）') }}</label>
          <t-input v-model="tr.name" :placeholder="$t('如 超温报警')" @change="commitTriggers" />
        </div>

        <div v-for="(r, ri) in tr.rules" :key="'r' + ri" class="rule-card mt-8">
          <div class="bind-head">
            <span class="bind-no">
              {{ $t('规则') }} {{ ri + 1 }}
              <span v-if="r.recover" class="tag-recover">{{ $t('兜底恢复') }}</span>
            </span>
            <t-button size="small" theme="danger" variant="text" @click="delRule(i, ri)">
              {{ $t('删除') }}
            </t-button>
          </div>

          <template v-if="!r.recover">
            <div class="form-item mt-8">
              <label class="form-title">{{ $t('条件组合') }}</label>
              <t-select v-model="r.join" @change="commitTriggers">
                <t-option value="and" :label="$t('全部满足 AND')" />
                <t-option value="or" :label="$t('任一满足 OR')" />
              </t-select>
            </div>

            <div v-for="(c, ci) in r.conditions" :key="'c' + ci" class="cond-card mt-8">
              <div class="bind-head">
                <span class="cond-no">{{ $t('条件') }} {{ ci + 1 }}</span>
                <t-button size="small" theme="danger" variant="text" @click="delCondition(i, ri, ci)">
                  {{ $t('删除') }}
                </t-button>
              </div>
              <div class="form-row-2 mt-8">
                <div class="form-item">
                  <label class="form-title">{{ $t('条件 key（写入属性）') }}</label>
                  <t-select
                    v-model="c.key"
                    :options="conditionKeyOptions"
                    filterable
                    creatable
                    @change="commitTriggers"
                  />
                </div>
                <div class="form-item">
                  <label class="form-title">{{ $t('比较') }}</label>
                  <t-select v-model="c.operator" :options="OPERATOR_OPTIONS" @change="commitTriggers" />
                </div>
              </div>
              <div class="form-item mt-8">
                <label class="form-title">
                  {{ $t('目标值') }}
                  <span v-if="targetHint(c.operator)" class="lbl-hint">{{ targetHint(c.operator) }}</span>
                </label>
                <t-input v-model="c.target" :placeholder="targetPlaceholder(c.operator)" @change="commitTriggers" />
              </div>
            </div>
            <t-button size="small" theme="default" variant="dashed" class="mt-8" @click="addCondition(i, ri)">
              <template #icon><add-icon /></template>{{ $t('添加条件') }}
            </t-button>
          </template>

          <div v-else class="hint mt-8">
            {{ $t('无条件兜底分支：前面规则均不满足时执行，把颜色恢复为正常态。') }}
          </div>

          <div class="form-row-2 mt-8">
            <div class="form-item">
              <label class="form-title">{{ r.recover ? $t('恢复填充色') : $t('满足时填充色') }}</label>
              <t-input v-model="r.color" placeholder="#FFFFFF" @change="commitTriggers" />
            </div>
            <div class="form-item">
              <label class="form-title">{{ r.recover ? $t('恢复文字色') : $t('满足时文字色（可选）') }}</label>
              <t-input v-model="r.textColor" placeholder="#000000" @change="commitTriggers" />
            </div>
          </div>
        </div>

        <div class="rule-actions mt-8">
          <t-button size="small" theme="default" variant="dashed" @click="addRule(i, false)">
            <template #icon><add-icon /></template>{{ $t('添加规则') }}
          </t-button>
          <t-button size="small" theme="default" variant="dashed" @click="addRule(i, true)">
            <template #icon><add-icon /></template>{{ $t('兜底恢复') }}
          </t-button>
        </div>
      </div>
      <t-button size="small" theme="primary" variant="dashed" class="mt-8" @click="addTrigger">
        <template #icon><add-icon /></template>{{ $t('新增触发器') }}
      </t-button>
      <div class="tip mt-12">
        {{ $t('规则按从上到下的顺序互斥判定，第一条满足即执行并停止；兜底分支放在最后用于恢复默认色。') }}
        {{ $t('仅在运行模式生效。') }}
        {{ $t('真实通信下引擎把数据点值写入绑定属性（如 text），故条件 key 须填写入属性 key；多数据点联合条件需聚合到单个属性或手写 fn。') }}
      </div>
    </template>
  </div>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref, watch } from 'vue';
import { Mode, PenActionType, TargetType } from '@meta2d/core';
import type { Condition, Event as TriggerEvent, Pen, Trigger } from '@meta2d/core';
import { AddIcon } from 'tdesign-icons-vue-next';
import { useSelection } from '../services/selections';
import {
  allPoints,
  ensureLoaded,
  recalcBindings,
} from '../services/datasources';
import { emitter } from '../services/emitter';

interface BindItem {
  key: string;
  label?: string;
  type: string;
  bind: { id: string };
  mock?: string;
  enableMock?: boolean;
}
/** 编辑器模型：Trigger(多互斥规则) × Rule(多条件 + AND/OR + SetProps) */
interface ConditionItem {
  key: string;
  operator: string;
  target: string;
}
interface RuleItem {
  join: 'and' | 'or';
  conditions: ConditionItem[];
  recover: boolean; // 无条件兜底分支，恢复默认色
  color: string;
  textColor: string;
}
interface TriggerItem {
  name: string;
  rules: RuleItem[];
}

const { selections } = useSelection();
const pen = computed<Pen | null>(() => (selections.pen as Pen) || null);
const hasSelection = computed(() => !!pen.value);
/** 状态符号（0.5.0 图库状态化）：带 symbolStates 三态图的图元 */
const isStateSymbol = computed(() => !!(pen.value as any)?.symbolStates?.run);

const PROP_KEYS = ['text', 'background', 'fill', 'stroke', 'visible', 'value', 'progress', 'rotate', 'symbolState'];
const VALUE_TYPES = ['float', 'integer', 'bool', 'string', 'object', 'array'];
const OPERATOR_OPTIONS = [
  { value: '>', label: '> 大于' },
  { value: '>=', label: '>= 大于等于' },
  { value: '<', label: '< 小于' },
  { value: '<=', label: '<= 小于等于' },
  { value: '=', label: '= 等于' },
  { value: '!=', label: '!= 不等于' },
  { value: '[)', label: '[) 区间' },
  { value: '![)', label: '![) 非区间' },
  { value: '[]', label: '[] 属于' },
  { value: '![]', label: '![] 不属于' },
];

function targetHint(op: string) {
  if (op === '[)' || op === '![)') return '格式 [80,95)';
  if (op === '[]' || op === '![]') return '格式 [1,2,3] 或 [30..50]';
  return '';
}
function targetPlaceholder(op: string) {
  if (op === '[)' || op === '![)') return '[80,95)';
  if (op === '[]' || op === '![]') return '[1,2,3]';
  return '如 95';
}

const bindings = ref<BindItem[]>([]);
const triggers = ref<TriggerItem[]>([]);

const pointOptions = computed(() => {
  const pts = allPoints();
  return pts.map((p) => ({
    value: p.key,
    label: p.name ? `${p.key} · ${p.name}` : p.key,
  }));
});

/**
 * 触发器条件 key 选项：引擎 setValue 后按写入属性键（Object.keys(val)）过滤条件，
 * 因此真实 MQTT/WS 数据流下必须用绑定写入的属性 key（如 text），而非数据点 key。
 * 选项列出本图元已绑定属性 + 常用属性，并保留已有条件中的自定义 key 以便兼容旧图纸。
 */
const conditionKeyOptions = computed(() => {
  const keys = new Set<string>();
  bindings.value.forEach((b) => b.key && keys.add(b.key));
  PROP_KEYS.forEach((k) => keys.add(k));
  triggers.value.forEach((t) =>
    t.rules.forEach((r) => r.conditions.forEach((c) => c.key && keys.add(c.key))),
  );
  return Array.from(keys).map((k) => {
    const b = bindings.value.find((x) => x.key === k);
    return { value: k, label: b?.bind.id ? `${k} ← ${b.bind.id}` : k };
  });
});

function defaultConditionKey(): string {
  return bindings.value[0]?.key || 'text';
}

/** 从当前 pen 的 properties / triggers 同步到本地编辑态 */
function loadFromPen() {
  const p = pen.value as any;
  if (!p) {
    bindings.value = [];
    triggers.value = [];
    return;
  }
  bindings.value = (p.properties || []).map((x: any) => ({
    key: x.key || 'text',
    label: x.label || '',
    type: x.type || 'float',
    bind: { id: x.bind?.id || '' },
    mock: x.mock || '',
    enableMock: !!x.enableMock,
  }));
  // 兼容旧的单条件单事件结构，也完整还原多规则多条件结构
  triggers.value = (p.triggers || []).map((t: Trigger): TriggerItem => ({
    name: t.name || '',
    rules: (t.events || []).map((ev): RuleItem => {
      const setProps = ev.actions?.find((a) => a.type === PenActionType.SetProps || a.payload);
      // 引擎 onSetProps 读取 payload.value；兼容早期直接写在 payload 顶层的旧结构
      const payload = setProps?.payload?.value || setProps?.payload || {};
      const conditions = ev.conditions || [];
      return {
        join: ev.isAny ? 'or' : 'and',
        conditions: conditions.map((c) => ({
          key: c.key || '',
          operator: c.operator || '>=',
          target: String(c.target ?? ''),
        })),
        recover: !conditions.length,
        color: payload.background || payload.fill || '',
        textColor: payload.color || '',
      };
    }),
  }));
}

/** 写回 pen 并通知画布 */
function commit() {
  const p = pen.value as any;
  if (!p) return;
  const props: BindItem[] = bindings.value
    .filter((b) => b.bind.id)
    .map((b) => {
      const item: BindItem = {
        key: b.key,
        label: b.label || undefined,
        type: b.type,
        bind: { id: b.bind.id },
      };
      if (b.mock && b.mock.trim()) item.mock = b.mock.trim();
      if (b.enableMock) item.enableMock = true;
      return item;
    });
  // 转成引擎结构：每个 Trigger 含多条互斥 Event；每条 Event 含多条 Condition，
  // isAny 决定 AND/OR；兜底规则输出空 conditions 的 Event，无条件执行恢复默认色。
  const trigs: Trigger[] = triggers.value
    .map((t): Trigger => ({
      name: t.name || undefined,
      events: t.rules
        .filter((r) =>
          r.recover ? !!(r.color || r.textColor) : r.conditions.some((c) => c.key && c.operator),
        )
        .map((r): TriggerEvent => {
          const styleProps: Record<string, string> = {};
          // 矩形/圆角矩形等图元背景是 background；fill 兼容部分原生图元
          if (r.color) {
            styleProps.background = r.color;
            styleProps.fill = r.color;
          }
          if (r.textColor) styleProps.color = r.textColor;
          return {
            ...(r.recover
              ? {}
              : {
                  isAny: r.join === 'or' ? true : undefined,
                  conditions: r.conditions
                    .filter((c) => c.key && c.operator)
                    .map((c): Condition => ({
                      key: c.key,
                      operator: c.operator as any,
                      target: c.target,
                      targetType: TargetType.Value,
                    })),
                }),
            actions: [{ type: PenActionType.SetProps, payload: { value: styleProps } }],
          };
        }),
    }))
    .filter((t) => t.events && t.events.length > 0);

  // 必须用纯数据副本写回：p 是 Vue 响应式 Proxy，若把 p.triggers 这类子对象直接交给
  // meta2d.setValue，会在 valsToPens 的 structuredClone 抛 DataCloneError，绑定写入失败。
  const plainProps: BindItem[] = JSON.parse(JSON.stringify(props));
  const plainTrigs: Trigger[] = JSON.parse(JSON.stringify(trigs));
  p.properties = plainProps;
  p.triggers = plainTrigs;

  const m = document.querySelector('le5le-meta2d') as any;
  if (m) {
    m.setValue({ id: p.id, properties: plainProps, triggers: plainTrigs }, { mode: Mode.Edit });
    recalcBindings();
  }
}

function commitTriggers() {
  commit();
}

function addBinding() {
  const pts = allPoints();
  bindings.value.push({
    key: 'text',
    label: '',
    type: pts[0]?.type || 'float',
    bind: { id: pts[0]?.key || '' },
    mock: '',
    enableMock: false,
  });
  commit();
}
function delBinding(i: number) {
  bindings.value.splice(i, 1);
  commit();
}
function onKeyChange(b: BindItem) {
  // 颜色类属性默认 bool/string 更合理，但保留用户选择
  commit();
}

function addTrigger() {
  triggers.value.push({
    name: '',
    rules: [
      {
        join: 'and',
        conditions: [{ key: defaultConditionKey(), operator: '>=', target: '95' }],
        recover: false,
        color: '#FF0000',
        textColor: '#FFFFFF',
      },
    ],
  });
  commit();
}
function delTrigger(i: number) {
  triggers.value.splice(i, 1);
  commit();
}
function addRule(i: number, recover: boolean) {
  const p = pen.value as any;
  triggers.value[i].rules.push(
    recover
      ? {
          join: 'and',
          conditions: [],
          recover: true,
          color: p?.fill || '#FFFFFF',
          textColor: p?.color || '#000000',
        }
      : {
          join: 'and',
          conditions: [{ key: defaultConditionKey(), operator: '>=', target: '80' }],
          recover: false,
          color: '#FFB347',
          textColor: '#000000',
        },
  );
  commit();
}
function delRule(i: number, ri: number) {
  triggers.value[i].rules.splice(ri, 1);
  commit();
}
function addCondition(i: number, ri: number) {
  triggers.value[i].rules[ri].conditions.push({
    key: defaultConditionKey(),
    operator: '>=',
    target: '95',
  });
  commit();
}
function delCondition(i: number, ri: number, ci: number) {
  triggers.value[i].rules[ri].conditions.splice(ci, 1);
  commit();
}

// 选中图元变化时重新载入
watch(pen, () => loadFromPen(), { deep: false });

onMounted(() => {
  ensureLoaded();
  loadFromPen();
});
emitter.on('datasources-changed', () => {
  // 点位表变了，选项自动更新（computed），无需重载绑定
});
emitter.on('open', () => loadFromPen());
</script>

<style lang="postcss" scoped>
.data-panel {
  .pen-info { display: flex; align-items: center; }
  .bind-card {
    padding: 10px;
    margin-bottom: 8px;
    border: 1px solid var(--color-border);
    border-radius: 4px;
    background: rgba(69, 131, 255, 0.02);
  }
  .bind-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    .bind-no { color: var(--color-primary); font-weight: 600; font-size: 12px; }
  }
  /* 右侧属性栏固定 300px：表单项标签堆叠在控件上方，列轨道用 minmax(0,1fr)
     防止被 TDesign 控件的最小内容宽度撑开导致横向溢出 */
  .form-item { display: flex; flex-direction: column; align-items: stretch; min-width: 0; }
  .form-item > label { width: auto; margin: 0 0 4px; line-height: 1.4; white-space: normal; overflow: visible; text-overflow: clip; }
  .form-item > div { min-width: 0; width: 100%; }
  :deep(.t-select__wrap), :deep(.t-input__wrap), :deep(.t-select), :deep(.t-input) { width: 100%; min-width: 0; }
  .form-row-2, .form-row-3, .form-row-4 { display: grid; gap: 8px; }
  .form-row-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .form-row-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .form-row-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .rule-card {
    padding: 8px;
    border: 1px solid var(--color-border);
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.02);
  }
  .cond-card {
    padding: 8px;
    border: 1px dashed var(--color-border);
    border-radius: 4px;
  }
  .cond-no { color: var(--color-desc); font-size: 12px; }
  .tag-recover { color: var(--color-warning); font-size: 11px; margin-left: 4px; }
  .lbl-hint { color: var(--color-desc); font-weight: 400; font-size: 11px; margin-left: 4px; }
  .rule-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .hint { font-size: 12px; color: var(--color-warning); margin-top: 4px; }
  .empty-tip {
    padding: 16px;
    text-align: center;
    color: var(--color-desc);
    font-size: 12px;
    border: 1px dashed var(--color-border);
    border-radius: 4px;
  }
  .sub-title { font-weight: 600; font-size: 13px; .desc { font-weight: 400; color: var(--color-desc); } }
  .tip {
    font-size: 12px;
    color: var(--color-desc);
    line-height: 1.7;
    padding: 8px 10px;
    background: rgba(69, 131, 255, 0.06);
    border-left: 2px solid var(--color-primary);
    border-radius: 0 4px 4px 0;
  }
}
</style>
