import React from 'react';
import { selectionTime, useSelectionLive, useSelectionVisibility } from './selectionLive';
import { selectionTimeConflictStatus, uniqueDisplayLabels } from '../utils/jwxkSchedule';
import { Button, InputNumber, Modal, Segmented, Switch, Typography } from 'antd';
import { CheckCircleOutlined, DownOutlined, ReloadOutlined, SwapOutlined } from '@ant-design/icons';

const { Text } = Typography;
const time = value => {
  if (!value) return '尚未检查';
  const date = selectionTime(value);
  return date.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
};

const candidateLabels = {
  full: '已满', unavailable: '不可选', race_lost: '名额已被抢先', submitting: '正在提交',
  time_conflict: '学校判定时间冲突',
  verifying: '核验选课中', verifying_drop: '核验退课中', mutation_uncertain: '提交待核验',
  module_limit: '模块已达上限', auth_required: '等待登录', rate_limited: '等待重试',
  needs_review: '请核验', data_unknown: '数据待确认', success: '已选中',
};

function courseStatus(task, result, item, items) {
  if (task.task_type === 'vacancy_swap') return candidateLabels[result.status] || '等待空位';
  if (result.confirmed_class_ids?.includes(item.class_id)) return '已选中';
  const same = result.confirmed_course_codes?.includes(item.course_code?.toUpperCase());
  const upgrading = task.selection_policy === 'upgrade' && task.execution?.stage_code === 'watching_upgrade';
  if (upgrading && !items.some(row => task.owned_classes?.[row.class_id] && row.utility < item.utility
    && (!same || item.course_code === row.course_code))) return '无需再选';
  if (!upgrading && same) return '同课号已选';
  if (!upgrading && result.status === 'success') return '无需再选';
  const rejected = task.rejected_classes?.[item.class_id];
  if (rejected) return candidateLabels[rejected.toLowerCase()];
  if (result.current_class_id === item.class_id) return candidateLabels[result.candidate_status] || '待核验';
  if (upgrading) return '等待空位';
  return task.status === 'failed' ? '未选中' : '待选';
}

// 预算按实际教学班计一次。同一班属于多个组时，色条沿用主归属组。
export const groupColor = index => ['#2563eb', '#078777', '#9360ce', '#c87815', '#d5526c'][index % 5];

export const weightScopeLocked = task => task.weight_status?.inflight || task.imported_operations?.length
  || (task.weight_application && task.weight_status?.phase !== 'prepared');

export function WeightBudget({ plan, children, groups = plan.groups || [] }) {
  const { used, budget, items, recommendation } = plan;
  if (!budget) return null;
  const left = budget - used;
  return <div className="bid-budget" data-over={left < 0 || undefined}>
    <div><b>{used}</b> / {budget} 点{children}<span>{left < 0 ? '待调出' : '剩余'} {Math.abs(left)} 点</span></div>
    <div aria-hidden="true">{(recommendation || items || []).map((row, index) => row.weight > 0 &&
      <i key={row.class_id} style={{ flex: row.weight, background: plan.manual ? groupColor(index) : groupColor(groups.findIndex(group => group.group_id === row.plan_group_id)) }} />)}
      {left > 0 && <i style={{ flex: left }} />}
    </div>
  </div>;
}

const scenarios = { conservative: '保守 ×0.8', neutral: '中性 ×1', aggressive: '激进 ×1.6' };

// 和 OptimizeGroupedWeights 采用相同的当前人数口径。观察名单时不启动全目录扫描。
export function bidModel(budget, spent, grade = budget?.grade_size) {
  if (!budget) return null;
  const total = budget.usage_known ? budget.total : budget.remaining + spent;
  const average = budget.market_bidders / grade;
  const valid = budget.market_peak <= grade && average <= Math.floor(total / budget.minimum) + 1e-9;
  return { unit: total / (valid ? Math.max(1, average) : 1), rough: !valid || !budget.usage_known };
}

const percentage = rate => rate >= 0.9995 ? '>99.9%' : (rate * 100).toFixed(1) + '%';

export function currentRate(model, course, points = course.devoted_weight) {
  const { capacity, weight_participant_count: count } = course;
  if (!(points > 0 && capacity > 0 && count != null && count >= 0)) return null;
  if (count < capacity) return '当前未满';
  if (!(model?.unit > 0)) return null;
  const scale = model.unit * Math.log(Math.max(count / capacity, 1.05)) + 1e-9;
  return percentage(-Math.expm1(-points / scale));
}

const rateLabel = (rate, model) => !rate || rate === '当前未满' ? rate : (model?.rough ? '模型粗估 ' : '模型估计 ') + rate;

export function bidEstimate(model, course, points) {
  return rateLabel(currentRate(model, course, points), model);
}

function WeightBasis({ item, value = item.weight, showCount, currentMarket, model, suggested }) {
  const [expanded, setExpanded] = React.useState(false);
  const { forecast_participants: demand, forecast_status: status, scenario_bids: bids, scenario_scales: scales } = item;
  const live = currentMarket && currentRate(model, currentMarket, value);
  const comparison = live && live !== '当前未满' && item.weight > 0 && value !== item.weight && currentRate(model, currentMarket, item.weight);
  const currentLabel = live && <>{suggested && '按建议投点 · '}{rateLabel(live, model)}{comparison && ' · 按建议 ' + comparison}</>;
  if (!item.recommendation_reason && !demand) return currentLabel && <span className="jwxk-basis">{currentLabel}</span>;
  const forecast = demand && value > 0 && status !== 'scope_mismatch';
  const estimate = (key, points) => {
    if (item.classification !== 'COMP') return '';
    const simulated = points === bids?.[key] ? item.scenario_bid_success_rates?.[key] : undefined;
    const rate = simulated ?? (scales?.[key] > 0 ? -Math.expm1(-points / scales[key])
      : points === item.weight && item.scenario_success_rates?.[key]);
    if (!Number.isFinite(rate)) return '';
    return percentage(rate);
  };
  const rate = currentMarket ? live : estimate('current', value);
  const label = currentLabel || rateLabel(rate, model) || (!currentMarket && item.classification === 'SAFE' ? '当前未满' : '测算依据');
  const explanation = <>
    {item.recommendation_reason && <div>{item.recommendation_reason}</div>}
    {forecast && <table>
      <caption>{currentMarket ? '各情景沿用上次测算的投点与人数' : '各情景按该行投点估算，录取以学校为准'}</caption>
      <thead><tr><th>情景</th><th>人数</th><th>投点</th><th>估计成功率</th></tr></thead>
      <tbody>
        {rate && <tr className="bid-current"><th>{suggested ? '建议' : '当前'}</th><td>{currentMarket?.weight_participant_count ?? item.current_participant_count}</td><td>{value}</td><td>{rate}</td></tr>}
        {Object.entries(scenarios).map(([key, label]) => {
          const bid = bids?.[key] ?? item.weight;
          return <tr key={key}><th>{label}</th><td>{Math.round(demand[key])}</td><td>{bid}</td><td>{estimate(key, bid) || '—'}</td></tr>;
        })}
      </tbody>
    </table>}
  </>;
  if (!showCount) return <details className="jwxk-basis"><summary>{label}</summary>{explanation}</details>;
  return <>
    <button className="bid-explain" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <DownOutlined rotate={expanded ? 0 : -90} />
      {item.current_capacity > 0 && <span>{item.current_participant_count}/{item.current_capacity} 人</span>}
      {label}
    </button>
    {expanded && <div className="jwxk-basis">{explanation}</div>}
  </>;
}

// 点击保留原生按钮的键盘行为。长按只重复仍挂载、未到边界的按钮。
export function StepButton({ label, delta, children, onStep }) {
  const timer = React.useRef();
  const repeated = React.useRef(false);
  const stop = React.useCallback(() => {
    clearTimeout(timer.current);
    window.removeEventListener('blur', stop);
  }, []);
  React.useEffect(() => stop, [stop]);
  const press = event => {
    if (!event.isPrimary || event.button !== 0) return;
    stop();
    repeated.current = false;
    const button = event.currentTarget;
    button.setPointerCapture(event.pointerId);
    window.addEventListener('blur', stop);
    const repeat = () => {
      if (button.disabled) return stop();
      repeated.current = true;
      button.click();
      timer.current = setTimeout(repeat, 95);
    };
    timer.current = setTimeout(repeat, 380);
  };
  return <button type="button" aria-label={label} disabled={!delta}
    onPointerDown={press} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
    onPointerMove={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
        repeated.current = true;
        stop();
      }
    }}
    onContextMenu={event => event.preventDefault()}
    onClick={event => { if (!repeated.current || !event.detail) onStep(delta); }}>{children}</button>;
}

export function BidStepper({ name, value, min, max, step, disabled, onChange }) {
  const offset = value % step;
  const move = delta => onChange(value + delta);
  return <div className="bid-stepper">
    {!disabled && <StepButton label={name + '减点'} delta={value > min && -(offset || step)} onStep={move}>−</StepButton>}
    <InputNumber min={min} max={max} step={step} precision={0} controls={false} inputMode="numeric" disabled={disabled}
      aria-label={name + '投权'} value={value} onFocus={event => event.target.select()} onChange={next => next != null && onChange(next)} />
    {!disabled && <StepButton label={name + '加点'} delta={value - offset + step <= max && step - offset} onStep={move}>+</StepButton>}
  </div>;
}

// 只移动本次调整所需的点数。测算后用当前人数下的边际收益，未测算时按可调余量分摊。
function adjustBid(plan, id, amount, pinned) {
  const { minimum, step, used, budget } = plan;
  const items = plan.items.map(row => ({ ...row }));
  const current = items.find(row => row.class_id === id);
  const others = items.filter(row => row !== current && row.weight && !row.pinned);
  let total = used + amount - current.weight;
  const target = amount > current.weight ? Math.min(total, budget) : used;
  current.weight = amount;
  current.pinned = pinned;
  const taking = total > target;
  const delta = taking ? -step : step;
  while (Math.abs(total - target) >= step) {
    let best, score = -Infinity;
    for (const row of others) {
      const model = plan.manual && plan.unrestricted ? plan.unrestricted.items.find(item => item.class_id === row.class_id) : row;
      if (taking ? row.weight - step < minimum : model.classification === 'SAFE') continue;
      const scale = model.scenario_scales?.current;
      const gain = scale ? Math.log(model.utility * -Math.expm1(-step / scale)) - (row.weight + Math.min(delta, 0)) / scale : -row.weight;
      const priority = taking ? -gain : gain;
      if (priority > score) {
        score = priority;
        best = row;
      }
    }
    if (!best) break;
    best.weight += delta;
    total += delta;
  }
  return { ...plan, items, used: total };
}

export function groupGoalLabel(group, items = group.items) {
  if (group.target_mode === 'credits') return '目标 ' + group.target_credits + ' 学分';
  if (group.target_mode === 'all') {
    const count = new Set(items?.map(row => row.course_code?.toUpperCase()).filter(Boolean)).size;
    return count ? '全选 ' + count + ' 门' : '全选';
  }
  return '目标 ' + group.target_count + ' 门';
}

function goalProgress(group) {
  if (group.credits_unknown) return '部分学分待核验';
  if (group.target_mode === 'credits') return group.selected_credits + ' / ' + group.target_credits + ' 学分';
  return (group.target_mode === 'all' ? '全选 ' : '') + (group.success_count ?? group.selected_count) + ' / ' + group.target_count + ' 门';
}

export function WeightEditor({ plan, onChange }) {
  const { minimum, step, items, recovery, manual, budget } = plan;
  const renderRow = (item, index) => {
    const name = item.course_name || item.course_code;
    const id = item.class_id;
    const row = items.find(entry => entry.class_id === id);
    const editable = row?.weight > 0 && !item.already_selected;
    const value = row?.weight ?? item.weight;
    const reserved = items.reduce((sum, entry) => entry === row || !entry.weight ? sum : sum + (entry.pinned ? entry.weight : minimum), 0);
    const maximum = Math.floor((budget - reserved) / step) * step;
    const change = (next, pin = true) => onChange(adjustBid(plan, id, next, pin));
    const delta = value - item.weight;
    const color = manual ? groupColor(index) : undefined;
    const suggestion = plan.unrestricted?.items.find(entry => entry.class_id === id)?.bid;
    const basis = manual ? plan.unrestricted?.courses?.find(entry => entry.class_id === id) : item;
    return <div className="jwxk-weight-row" key={id} style={{ '--group-color': color }}>
      <div><b>{name}</b>
        <small>{[item.teacher, item.class_number, !manual && item.credits && item.credits + ' 学分', manual ? '原投 ' + item.weight + ' 点' : item.utility && '意愿 ' + item.utility].filter(Boolean).join(' · ')}</small>
        {manual && !basis && <small className="bid-probability">{bidEstimate(plan.model, item, value)}</small>}
        {plan.groups && item.plan_group_ids?.length > 1 && <small>同时计入 {plan.groups.filter(group => group.group_id !== item.plan_group_id && item.plan_group_ids.includes(group.group_id)).map(group => group.name).join('、')}</small>}
        {!recovery && !manual && item.current_weight > 0 && <small>{item.action === 'switch' ? '原班' : '当前'}已投 {item.current_weight} 点</small>}
      </div>
      {editable ? <BidStepper name={name} value={value} min={minimum} max={maximum}
        step={step} disabled={!!recovery} onChange={next => change(next)} /> : <span>{item.selected_elsewhere ? '同课号已选' : item.already_selected ? '已选中' : item.withdraw_only ? '仅撤回原志愿' : '本次不投'}</span>}
      {!recovery && <>
        {basis && <WeightBasis item={basis} value={value} showCount />}
        {editable && <div className="bid-pin">
          {value % step ? <strong>每次 {step} 点</strong> : !!delta && <strong>{delta > 0 ? '+' : ''}{delta}</strong>}
          <label><Switch size="small" checked={!!row.pinned} aria-label={name + '固定点数'} onChange={next => change(value, next)} />
          {row.pinned ? '已固定' : '固定'}
        </label>
        </div>}
        {editable && suggestion > 0 && <div className="bid-adopt">
          <span>建议 {suggestion} 点</span>
          {suggestion === value ? <span>与当前一致</span> : suggestion > maximum
            ? <span>{items.some(entry => entry !== row && entry.pinned) ? '其他课程已固定' : '需预留最低投点'}，最多 {maximum} 点</span>
            : <button type="button" aria-label={name + '采纳 ' + suggestion + ' 点'}
                onClick={() => change(suggestion, false)}>{row.pinned ? '解锁并采纳' : '采纳'}</button>}
        </div>}
      </>}
    </div>;
  };
  if (manual || recovery || !plan.groups?.length) return plan.courses.map(renderRow);
  const included = plan.courses.filter(row => !row.withdraw_only && (row.selected || row.weight || row.already_selected));
  const excluded = plan.courses.filter(row => !included.includes(row) && !row.withdraw_only);
  const drops = plan.courses.filter(row => row.withdraw_only);
  const ungrouped = included.filter(row => !plan.groups.some(group => row.plan_group_id === group.group_id));
  const groupRows = group => {
    const rows = included.filter(row => row.plan_group_id === group.group_id);
    return group.target_mode === 'credits' ? rows.sort(rankByChoice) : rows;
  };
  return <>
    {plan.groups.map((group, index) => <section key={group.group_id} className="bid-group" style={{ '--group-color': groupColor(index) }}>
      <header><b>{group.name}</b><span>{goalProgress(group)}</span></header>
      {groupRows(group).map(renderRow)}
      {included.filter(row => row.plan_group_id !== group.group_id && row.plan_group_ids?.includes(group.group_id)).map(row =>
        <p key={row.class_id} className="bid-estimate">{row.course_name} · 与其他组共用这笔投权</p>)}
      {group.selected_count === 0 && <p className="bid-estimate">本组暂无入选课程</p>}
    </section>)}
    {ungrouped.map(renderRow)}
    {drops.length > 0 && <section className="bid-group is-drop"><header>将撤回原志愿</header>{drops.map(renderRow)}</section>}
    {excluded.length > 0 && <details className="bid-excluded"><summary>本次不投 · {excluded.length} 个教学班</summary>{excluded.map(renderRow)}</details>}
  </>;
}

// 只派生展示数据。待执行、提交中和待核验的清单始终由任务自己的状态机解释。
function observedWeights(task, live) {
  const state = task.weight_status || {};
  if (!live || !['waiting', 'paused', 'running', 'draft'].includes(task.status) || task.weight_application
    || weightScopeLocked(task) || state.pending_add?.length || state.pending_drop?.length
    || ![undefined, 'idle', 'complete', 'market_refresh'].includes(state.phase)) return state;
  if (!live.bids) return { ...state, unverified: true, budget: null };
  const preview = !state.recommendation?.length && live.preview?.task_id === task.task_id && live.preview?.revision === task.revision ? live.preview : null;
  const advice = preview?.courses || state.recommendation;
  const byClass = new Map(live.bids.map(row => [row.class_id, row]));
  const rows = new Map();
  for (const item of task.items || []) {
    const id = item.class_id;
    if (rows.has(id) || task.active_weight_group_ids?.length && !task.active_weight_group_ids.includes(item.plan_group_id)) continue;
    const record = byClass.get(id);
    const rec = advice?.find(row => row.class_id === id);
    const weight = Number(record?.devoted_weight || 0);
    rows.set(id, { class_id: id, plan_group_id: item.plan_group_id, record, weight, verified_weight: weight || undefined,
      previous: rec, credits: rec?.credits, selected_elsewhere: rec?.selected_elsewhere, already_selected: !record && rec?.already_selected });
  }
  const recommendation = [...rows.values()];
  const used = recommendation.reduce((sum, row) => sum + row.weight, 0);
  return { ...state, observed: true, model: live.model, recommendation, used, preview, warnings: preview?.warnings || state.warnings,
    budget: live.remaining == null ? null : Math.min(used + live.remaining, task.weight_limit || Infinity) };
}

function weightAdvice(rec, actual) {
  if (rec.withdraw_only && actual) return '建议撤回';
  if (!rec.weight) return rec.action === 'alternative' ? '备选班' : '建议不投';
  if (actual === rec.weight) return rec.pinned ? '已固定' : '建议保持';
  return (rec.action === 'switch' ? '建议换班投 ' : '建议 ') + rec.weight + ' 点';
}

function WeightInfo({ task, item, quote }) {
  const state = task.weight_status || {};
  const match = row => row?.class_id === item.class_id;
  const rec = state.recommendation?.find(match);
  const basis = rec?.previous || rec;
  const count = quote?.weight_participant_count ?? rec?.record?.weight_participant_count ?? basis?.current_participant_count ?? item.weight_participant_count;
  const capacity = quote?.capacity ?? rec?.record?.capacity ?? basis?.current_capacity ?? item.capacity;
  const bid = rec?.weight;
  const current = rec ? rec.verified_weight ?? rec.current_weight : item.devoted_weight;
  let action = task.weight_status === null ? '未参与' : '待测算';
  if (state.unverified || match(state.inflight)) action = '待核验';
  else if (rec?.already_selected) action = rec.selected_elsewhere ? '同课号已选' : '已选中';
  else if (state.observed && !bid) action = '未投权';
  else if (rec?.verified_weight === 0) action = bid ? '待投 ' + bid + ' 点' : '已撤回';
  else if (rec?.withdraw_only || (!bid && state.pending_drop?.some(match))) action = '仅撤回';
  else if (rec && !bid) action = rec.action === 'alternative' ? '备选班' : '本次不投';
  else if (bid) {
    if (rec.pinned) action = '固定 ' + bid + ' 点';
    else if (rec.verified_weight === bid) action = '已投 ' + bid + ' 点';
    else if (rec.action === 'switch') action = '换班投 ' + bid + ' 点';
    else if (rec.action === 'keep') action = '保持 ' + bid + ' 点';
    else action = (current ? current + ' → ' : '拟投 ') + bid + ' 点';
  }
  return <>
    <span className="jwxk-task-count">{count ?? '—'} / {capacity ?? '—'}</span>
    <div className="jwxk-bid"><b data-action={rec?.verified_weight != null ? 'verified' : rec?.action}>{action}</b>
      {rec?.previous && !rec.previous.already_selected && <small>{weightAdvice(rec.previous, bid)}</small>}
      {!state.observed && !state.unverified && (rec?.withdraw_only || rec?.action === 'switch' && rec.verified_weight == null) && current > 0 && <small>原投 {current} 点</small>}
    </div>
    {rec && !state.unverified && <WeightBasis item={basis} value={bid || basis.weight} suggested={!bid && basis.weight > 0}
      currentMarket={state.observed ? { capacity, weight_participant_count: count } : null} model={state.model} />}
  </>;
}

const policies = { fill: '按序选满', preferred: '只等首选', upgrade: '保底后换优' };

const fallbackHint = '按意愿值从高到低抢课，确认没抢到就自动尝试下一顺位。';
const policyHints = {
  fill: fallbackHint + '选满即停。',
  preferred: '只抢标为“首选”的课。满员就等空位，跳过备选。',
  upgrade: <div className="jwxk-upgrade-steps">
    <b>先抢课</b><span>{fallbackHint}</span>
    <b>再换优</b><span>抢到保底课并选满后，持续检查意愿值更高的课。确认有空位且可选时，自动退掉保底课，再抢高意愿课。</span>
  </div>,
};

// 只在展开的任务内更新倒计时，读取任务快照仍按后台的下次检查时间安排。
function OpeningCountdown({ at, first }) {
  const [now, setNow] = React.useState(Date.now);
  const seconds = Math.ceil((Date.parse(at) - now) / 1000);
  const ticking = seconds > 0;
  React.useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  if (!ticking) return <p>等待后台核验轮次</p>;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remaining = [
    hours && hours + ' 小时',
    minutes && minutes + ' 分钟',
    !hours && seconds % 60 && seconds % 60 + ' 秒',
  ].filter(Boolean).join(' ');
  return <p><b>{remaining}后</b>{first ? '开始轮询，先检查登录和轮次' : '再次核验轮次和选课资格'}</p>;
}

function taskStatus(task) {
  const { status, execution = {} } = task;
  if (status === 'paused' && execution.stage_code === 'manual_pause') return '随手动操作暂停';
  const label = { success: '已完成', failed: '未达标', paused: '已暂停', draft: '待启动', needs_review: '请核验结果' }[status];
  if (label) return label;
  if (execution.state === 'error') return '等待重试';
  if (task.manual_check_requested_at) return '检查中';
  return ({ scheduled: '已启动', waiting_start: '已启动', watching_upgrade: '等待换优',
    waiting_access: '等待资格', confirm_notice: '待确认须知', upgrade_drop: '换课中', upgrade_select: '换课中',
  })[execution.stage_code] || '运行中';
}

export const rankByChoice = (a, b) => Number(b.utility || 5) - Number(a.utility || 5)
  || String(a.course_code).localeCompare(String(b.course_code)) || String(a.class_id).localeCompare(String(b.class_id));

function ranked(group, task) {
  if (group.target) return [group.target];
  return group.items || (task.items || []).filter(item => item.plan_group_id === group.group_id).sort(rankByChoice);
}

function preferredCutoff(items, target) {
  const codes = new Set();
  for (const item of items) {
    codes.add(item.course_code?.toUpperCase());
    if (codes.size >= target) return Number(item.utility || 5);
  }
  return 0;
}

function taskPreview(task, groups, ended) {
  const courses = groups.flatMap(group => {
    const items = ranked(group, task);
    if (ended) {
      const codes = task.group_results?.[group.group_id]?.confirmed_course_codes || [];
      return items.filter(item => codes.includes(item.course_code?.toUpperCase()));
    }
    if (task.selection_policy !== 'preferred') return items;
    const cutoff = preferredCutoff(items, group.target_count);
    return items.filter(item => Number(item.utility || 5) >= cutoff);
  });
  return uniqueDisplayLabels(courses, item => item.course_name || item.course_code).join('、');
}

function WeightGroups({ task, onGroup, schedule, onCourse, batch, refresh, panelQuotes, warnings }) {
  const [open, setOpen] = React.useState('');
  const state = task.weight_status || {};
  return task.groups?.map((group, index) => {
    const id = group.group_id;
    const expanded = task.groups.length === 1 || open === id;
    const items = ranked(group, task);
    const excluded = task.active_weight_group_ids?.length > 0 && !task.active_weight_group_ids.includes(id);
    const result = task.group_results?.[id];
    const goal = !excluded && !state.observed && !state.unverified && (result?.confirmed_records ? result : state.groups?.find(row => row.group_id === id));
    const rows = excluded ? undefined : state.recommendation?.filter(row => items.some(item => item.class_id === row.class_id));
    const points = rows?.reduce((sum, row) => sum + (row.weight || 0), 0);
    const review = !excluded && (state.unverified || items.some(item => item.class_id === state.inflight?.class_id));
    const confirmed = points > 0 && rows.every(row => row.verified_weight === row.weight || row.action === 'keep'
      || !row.weight && !row.withdraw_only);
    const summary = excluded ? '未参与' : state.observed && !points ? '未投权' : result?.confirmed_records ? '已核验'
      : rows?.length ? (confirmed ? '已投 ' : '建议 ') + points + ' 点' : '待测算';
    return <article className="jwxk-task jwxk-weight-group" data-excluded={excluded || undefined} style={{ '--group-color': groupColor(index) }} key={id}>
      <button type="button" className="jwxk-task-head" aria-expanded={expanded} disabled={task.groups.length === 1}
        onClick={() => {
          setOpen(expanded ? '' : id);
          if (!expanded) onGroup?.(id);
        }}>
        <span className="jwxk-task-title"><strong>{group.name}</strong>
          <span data-status={review ? 'needs_review' : confirmed ? 'success' : points ? 'running' : ''}>{review ? '待核验' : summary}</span>
          {!expanded && <small className="jwxk-task-preview">{taskPreview(task, [group])}</small>}
        </span>
        <span className="jwxk-task-meta"><span>{goal ? goalProgress(goal) : groupGoalLabel(group, items)}</span>
          <span>{items.length} 个候选{items.some(item => warnings?.[item.class_id]) && <em className="jwxk-conflict-flag">有冲突</em>}</span>
        </span>
        {task.groups.length > 1 && <DownOutlined rotate={expanded ? 180 : 0} />}
      </button>
      {expanded && <TaskGroup batch={batch} refresh={refresh} panelQuotes={panelQuotes} warnings={warnings} task={excluded ? { ...task, weight_status: null } : task} group={group} schedule={schedule} onCourse={onCourse} />}
    </article>;
  });
}

function TaskGroup({ task, group, policy, schedule, onCourse, conflicts, single, batch, refresh, panelQuotes, warnings }) {
  const swap = task.task_type === 'vacancy_swap';
  const weight = task.task_type === 'weight_strategy';
  const result = (swap ? task.swap_results : task.group_results)?.[group.group_id] || {};
  const items = ranked(group, task);
  const preparing = !task.status || task.status === 'draft';
  const setup = preparing && !weight && !swap;
  const cutoff = preferredCutoff(items, group.target_count);
  const done = task.status === 'success' && !weight;
  const marketRoot = React.useRef(null);
  const visible = useSelectionVisibility(marketRoot, !done && batch?.code, items.map(item => item.class_id).join(','));
  const quotes = useSelectionLive(batch, refresh, items.filter(item => visible?.has(item.class_id) && !panelQuotes?.[item.class_id]));
  const codes = result.confirmed_course_codes || [];
  // 旧任务只在已确认的提交记录里保存班号，不能把同课号的备选班也列成已选。
  const confirmed = result.confirmed_class_ids || codes.map(code => task.results?.slice().reverse().find(row =>
    row.group_id === group.group_id && row.state === 'confirmed' && row.course_code?.toUpperCase() === code)?.class_id);
  const chosen = done && !swap ? items.filter(item => confirmed.includes(item.class_id)) : items;
  return <section ref={marketRoot} className="jwxk-task-group">
    {!weight && !single && <header><strong>{group.name}</strong>
      {!swap && <Text type="secondary">已选 {result.success_count || 0} / {group.target_count} 门</Text>}
    </header>}
    {swap && !done && <Text type="warning">出现空位后先退 {group.drop_courses.map(item => item.course_name).join('、')}，再选下方课程</Text>}
    {done && !swap && codes.filter(code => !chosen.some(item => item.course_code?.toUpperCase() === code)).map(code =>
      <p key={code}>已选 {items.find(item => item.course_code?.toUpperCase() === code)?.course_name || code} · 教学班见已选结果</p>)}
    {done && !chosen.length && !codes.length && <Text>学校已确认完成，具体班次见已选结果。</Text>}
    {weight && <div className="jwxk-task-columns is-weight"><span>课程</span><span>已投注 / 容量</span><span>投权安排</span></div>}
    {setup && items.length > 0 && <div className="jwxk-task-columns">
      <span>抢选顺序</span><span>已选 / 容量</span><span>选课检查</span>
    </div>}
    {chosen.map(item => {
      const preferred = Number(item.utility || 5) >= cutoff;
      const skip = !preferred && policy === 'preferred';
      const live = (swap || item.class_id === result.current_class_id) && result.last_participant_snapshot;
      const quote = panelQuotes?.[item.class_id] || quotes?.[item.class_id];
      const recent = live && Date.parse(result.data_updated_at) > (quote?.checked || 0);
      const counts = recent ? live : quote || live || (preparing && item);
      let status = courseStatus(task, result, item, items);
      const countKnown = counts && counts.capacity != null && counts.selected_count != null;
      const full = countKnown ? counts.selected_count >= counts.capacity : item.full;
      if (skip && status === '待选') status = '本次不抢';
      if (countKnown && counts === quote && !full && ['已满', '等待空位', '名额已被抢先'].includes(status)) {
        status = task.status === 'paused' ? '有空位，继续任务后核验' : '有空位，等待核验';
      }
      const name = item.course_name || item.course_code;
      const conflict = conflicts?.[item.class_id];
      const check = selectionTimeConflictStatus(conflict);
      const overlap = !done && !swap && warnings?.[item.class_id];
      const credits = group.target_mode === 'credits' && (task.weight_status?.recommendation?.find(row => row.class_id === item.class_id)?.credits || item.credits);
      const preference = !done && !swap && '意愿 ' + (item.utility || 5);
      const metadata = [item.teacher, item.class_number, credits && credits + ' 学分', weight && preference].filter(Boolean).join(' · ');
      const meetings = item.schedules?.length && schedule?.(item);
      const detail = [metadata, ...(weight && meetings ? meetings.split('；') : [meetings]), item.location, !weight && preference].filter(Boolean);
      const rowClass = weight ? 'is-weight' : done ? 'is-chosen' : setup ? 'is-setup' : 'is-live';
      return <div key={item.class_id} data-market-class={item.class_id} className={'jwxk-task-row ' + rowClass} data-skipped={skip && setup || undefined}>
        <div className="jwxk-task-course">
          {done ? <CheckCircleOutlined /> : setup && <span className={preferred ? 'is-first' : ''}>
            {preferred ? '首选' : policy === 'upgrade' ? '保底' : '备选'}
          </span>}
          <div>
            {done || !onCourse ? <b>{name}</b> : <button className="jwxk-plan-course-link is-primary" type="button" title={item.course_code} onClick={() => onCourse(item)}>{name}</button>}
            {(detail.length > 0 || overlap) && <span>{weight
              ? detail.map((part, index) => <span key={index}>{part}</span>)
              : detail.join(' · ')}
              {overlap && <span className="jwxk-conflict-detail">{overlap.join('\n')}</span>}
            </span>}
          </div>
        </div>
        {weight ? <WeightInfo task={task} item={item} quote={quote} /> : !done && <>
          <span className="jwxk-task-count">{countKnown && <>
            <span className={counts === quote ? 'is-current' : ''}>{counts === quote ? '当前' : counts === live ? '最近检查' : '加入时'} </span>{counts.selected_count} / {counts.capacity} 人
          </>}</span>
          {preparing ? <span className="jwxk-task-checks">
            {skip ? <Text type="secondary">本次不抢</Text> : <>
              {full && <Text type="secondary">已满</Text>}
              {item.eligibility_status === 'unavailable' && <Text type="danger">官方不可选</Text>}
              {item.eligibility_status === 'unknown' && <Text type="secondary">资格待核验</Text>}
              {check === 'conflict' && !overlap && <Text type="danger">时间冲突</Text>}
              {check === 'unknown' && <Text type="secondary">{conflict?.reason === 'course_schedule_missing' ? '无排课时间' : '时间待核验'}</Text>}
              {!full && item.eligibility_status === 'selectable' && check === 'clear' && <Text type="success">无时间冲突</Text>}
            </>}
          </span> : <Text type={status === '已选中' ? 'success' : ['正在提交', '提交待核验', '请核验'].includes(status) ? 'warning' : 'secondary'}>{status}</Text>}
        </>}
      </div>;
    })}
  </section>;
}

function confirmUpgrade(task, start) {
  const items = ranked(task.groups[0], task);
  Modal.confirm({
    centered: true, title: '允许本组自动退课换优？', okText: '确认启动换优', cancelText: '返回', okButtonProps: { danger: true },
    content: <>{policyHints.upgrade}
      <ol className="jwxk-confirm-order">{items.map(item => <li key={item.class_id}>
        <span><b>{item.course_name || item.course_code}</b><br />{[item.teacher, item.class_number || item.class_id].filter(Boolean).join(' · ')}</span>
        <span>意愿 {item.utility || 5}</span>
      </li>)}</ol>
      <p>只退本任务抢到的低意愿课。手动选的课和意愿值相同的班次都会保留。</p>
      <Text type="danger">先退后选，空位可能被抢走，原课也可能选不回来。</Text></>, onOk: start,
  });
}

export default function SelectionAutomationTask({ task = {}, liveWeights, group, busy, onAction, startLabel, schedule, onCourse,
  onCreate, onCatalog, onSelected, conflicts, onSwap, onGroup, batch, refresh, panelQuotes, warnings: planWarnings, expanded = true, onToggle, choice = 'fill', onChoice }) {
  const { status, task_type: type, task_id: id, execution = {} } = task;
  const active = ['running', 'waiting'].includes(status);
  const ended = ['success', 'failed'].includes(status);
  const weight = type === 'weight_strategy';
  const swap = type === 'vacancy_swap';
  const groups = group ? [group] : (swap ? task.swap_groups : task.groups) || [];
  const single = groups.length === 1;
  const main = groups[0];
  const label = status && taskStatus(task);
  const opening = active && !task.manual_check_requested_at && execution.state !== 'error' && ['scheduled', 'waiting_start'].includes(execution.stage_code);
  const scheduled = opening && execution.stage_code === 'scheduled';
  const items = expanded ? groups.flatMap(entry => ranked(entry, task)) : [];
  const policy = status ? task.selection_policy || 'fill' : choice;
  const editable = !weight && !swap && single && (!status || ['draft', 'paused'].includes(status)) && !task.pending_selection && !task.upgrade;
  const selected = groups.reduce((n, entry) => n + (task.group_results?.[entry.group_id]?.success_count || 0), 0);
  const target = groups.reduce((n, entry) => n + (entry.target_count || 0), 0);
  const title = group ? '新建抢选任务' : weight ? '自动投权' : single && !swap ? main.name : task.name;
  const state = weight ? observedWeights(task, liveWeights) : {};
  let next = task.next_attempt_at;
  let timeLabel = '下次检查';
  if (opening) {
    next = execution.opens_at || task.start_at;
    timeLabel = '本轮开放';
  } else if (execution.state === 'error') {
    timeLabel = '下次重试';
  } else if (weight) {
    next = state.next_rebalance_at || state.scheduled_at || state.round_end_at;
    timeLabel = state.next_rebalance_at ? '下次重算' : state.scheduled_at ? '截止调整' : '轮次结束';
  }
  const preparing = !status || status === 'draft';
  const showPolicy = items.length > 1 || policy !== 'fill';
  let progress;
  if (weight) {
    progress = task.active_weight_group_ids?.length < groups.length ? `参与 ${task.active_weight_group_ids.length} / ${groups.length} 组`
      : state.observed ? '本轮实际投点' : state.budget ? (state.recommendation?.[0]?.scenario_bids ? '按当前人数分配' : '上次建议') : groups.length + ' 个方案组';
  } else if (!swap) {
    progress = preparing || execution.stage_code === 'manual_pause' ? '目标 ' + target + ' 门' : '已选 ' + selected + ' / ' + target + ' 门';
  }
  const notice = active && execution.state === 'running' ? execution.stage : task.message;
  const strategy = (!editable || !showPolicy || !expanded) && !ended && type === 'selection' && policies[policy];
  const heading = <>
    <span className="jwxk-task-title">
      <strong>{title}</strong>
      {label && <span data-status={active && execution.state === 'error' ? 'needs_review' : status}>{label}</span>}
      {!expanded && type === 'selection' && <small className="jwxk-task-preview">
        {taskPreview(task, groups, ended)}
      </small>}
    </span>
    <span className="jwxk-task-meta">
      {group && <span>{group.name}</span>}
      {progress && <span>{progress}{task.weight_limit > 0 && ' · 上限 ' + task.weight_limit + ' 点'}{weight && task.grade_size > 0 && ' · 年级 ' + task.grade_size + ' 人'}</span>}
      {strategy && <span>{strategy}</span>}
      {expanded && status === 'draft' && task.start_at && task.end_at && <span className="jwxk-task-time">开放 {time(task.start_at)} 至 {time(task.end_at)}</span>}
      {expanded && active && next && <span className="jwxk-task-time">{timeLabel} {time(next)}</span>}
    </span>
    {onToggle && <DownOutlined rotate={expanded ? 180 : 0} />}
  </>;
  const header = onToggle
    ? <button type="button" className="jwxk-task-head" aria-expanded={expanded} onClick={onToggle}>{heading}</button>
    : <header className="jwxk-task-head">{heading}</header>;
  if (!expanded) return <article className="jwxk-task">{header}</article>;
  const actionProps = action => ({ onClick: () => onAction(task, action), disabled: !!busy, loading: busy === id + ':' + action });
  const start = () => onAction(task, 'start');
  const reviewOnly = !items.length && !!(task.upgrade || task.pending_selection || task.weight_application);
  const startAction = policy === 'upgrade' && !reviewOnly ? () => confirmUpgrade(task, start) : start;
  const insufficient = !swap && !weight && single && new Set(items.map(item => item.course_code?.toUpperCase())).size < target;
  const tied = new Set(items.map(item => Number(item.utility || 5))).size < 2;
  const remove = status && <Button type="text" disabled={!!busy} onClick={() => Modal.confirm({
    title: ended ? '移除这条任务记录？' : '停止并移除任务？', content: '已提交的选退课仍以学校结果为准。',
    okText: '移除任务', cancelText: '返回', okButtonProps: { danger: true }, onOk: () => onAction(task, 'cancel'),
  })}>{ended ? '移除记录' : status === 'draft' ? '删除草稿' : '取消任务'}</Button>;
  const warning = insufficient ? '请增加不同课号的候选，或调低目标门数' : policy === 'upgrade' && tied ? '请给首选更高的意愿值' : '';
  const courses = [...items, ...(task.swap_groups || []).flatMap(entry => entry.drop_courses)];
  const history = [...(execution.events || []), ...(task.results || [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 8);
  const overview = <article className="jwxk-task">
    {header}
    {weight && <WeightBudget plan={state} groups={groups} />}
    {state.observed && <small>{state.preview?.message || (state.preview?.market_at ? '建议按 ' + time(state.preview.market_at) + ' 的市场试算'
      : state.last_calculated_at ? '上次建议 ' + time(state.last_calculated_at) : !task.weight_status?.recommendation?.length && '暂无策略建议')}</small>}
    {opening && <OpeningCountdown key={task.next_attempt_at} at={task.next_attempt_at} first={scheduled} />}
    {!opening && !preparing && (weight || status !== 'success') && notice && (
      <p role="status" className={execution.state === 'error' || status === 'needs_review' ? 'is-error' : ''}>
        {notice}
      </p>
    )}
    {editable && items.length > 0 && (showPolicy || warning) && <div className="jwxk-policy">
      {showPolicy && <Segmented aria-label="抢选方式" value={policy} disabled={!!busy} options={Object.entries(policies).map(([value, name]) => ({ value, label: name }))}
        onChange={value => status ? onAction(task, 'policy', value) : onChoice(value)} />}
      {warning ? <Text type="warning">{warning}</Text> : <div>
        {policyHints[policy]}
        {policy === 'upgrade' && <Text type="danger">先退后选，可能失去原名额。</Text>}
      </div>}
    </div>}
    {weight && !active && !ended && weightScopeLocked(task) && <p>先核验原清单并完成剩余步骤，再切换方案组。</p>}
    {weight && state.warnings?.length > 0 && <details className="jwxk-risk"><summary>策略提示 · {state.warnings.length}</summary>{state.warnings.map(value => <div key={value}>{value}</div>)}</details>}
    {!weight && groups.map(entry => <TaskGroup key={entry.group_id} panelQuotes={panelQuotes} warnings={planWarnings} task={task} batch={batch} refresh={refresh} group={entry} policy={policy} single={single}
      schedule={schedule} onCourse={onCourse} conflicts={conflicts} />)}
    <footer>
      {status && status !== 'draft' && <details>
        <summary>执行记录<span> · {task.attempt_count || 0} 次检查</span></summary>
        {task.start_at && task.end_at && <div>开放 {time(task.start_at)} 至 {time(task.end_at)}</div>}
        {active && (opening || weight) && task.next_attempt_at && <div>下次检查 {time(task.next_attempt_at)}</div>}
        <div>最近检查 {time(task.last_attempt_at)} {execution.last_duration_ms != null && `· 耗时 ${execution.last_duration_ms} ms`}</div>
        {active && !opening && !weight && <div>{task.polling_mode === 'opening_burst' ? '开场首轮' : '空位追踪'} · {task.poll_interval_seconds} 秒基础间隔</div>}
        {execution.last_ok_interval_ms > 0 && <div>最近正常检查间隔 {(execution.last_ok_interval_ms / 1000).toFixed(1)} 秒</div>}
        {execution.last_limited_at && <div>上次限流 {time(execution.last_limited_at)}</div>}
          {weight && <div>最近计算 {time(task.weight_status?.last_calculated_at)} · 最近调整 {time(task.weight_status?.last_adjusted_at)}</div>}
        {history.map((entry, index) => {
          const course = courses.find(item => item.class_id === entry.class_id);
          const operation = { weight_drop: '撤回权重', weight_withdraw: '撤回权重', weight_add: '投权', weight_reapply: '重新投权', drop: '退选' }[entry.action];
          return <div key={index}>{time(entry.at)} · {operation} {course?.course_name || entry.course_code} {entry.message || entry.code}</div>;
        })}
        {remove}
      </details>}
      {onSwap && items.length > 0 && <Button type="text" icon={<SwapOutlined />} onClick={() => onSwap(items[0])}>指定换课</Button>}
      {status === 'draft' && remove}
      {!items.length && single && !weight && !swap && editable ? <Button type="primary" onClick={onCatalog}>去目录选课</Button>
        : ended ? <Button type="primary" onClick={onSelected}>查看已选结果</Button>
        : active ? <>
          <Button {...actionProps('check_now')} icon={<ReloadOutlined />}>{weight && !opening ? '执行策略' : '立即检查'}</Button>
          <Button {...actionProps('pause')}>{weight ? '暂停本轮' : '暂停'}</Button>
        </> : group ? <Button type="primary" disabled={!!busy || !!warning} loading={busy === 'create'} onClick={() => onCreate(group, choice)}>创建任务草稿</Button>
        : <Button type="primary" {...actionProps('start')} onClick={startAction} disabled={!!busy || (!reviewOnly && (!!warning || !items.length))}>{weight && weightScopeLocked(task) ? '继续原清单' : reviewOnly ? '核验结果' : startLabel}</Button>}
    </footer>
  </article>;
  return weight ? <>{overview}<WeightGroups panelQuotes={panelQuotes} warnings={planWarnings} task={{ ...task, weight_status: state }} batch={batch} refresh={refresh} onGroup={onGroup} schedule={schedule} onCourse={onCourse} /></> : overview;
}
