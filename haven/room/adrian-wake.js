import { gatewayRequest } from './gateway-adapter.js';
import { usageReceipt } from './usage-receipt.js';
import { windowLocation } from './window-location.js';

const $ = id => document.getElementById(id);
const thread = windowLocation('haven.gateway.last-window.v1').id;
const threadQuery = '?' + new URLSearchParams({ thread });
const actionNames = new Map([['message', '发了一条消息'], ['note', '留了一张便签'],
  ['diary', '写了一篇日记'], ['quiet', '安静待了一会儿']]);
const sourceNames = new Map([['default', '兜底定时'], ['self', '阿川自己约的'], ['user', '手动约好']]);
const triggerNames = new Map([['manual', '手动唤醒'], ['scheduled', '按时醒来']]);
const resultNames = new Map([['message', '去聊天看看 ›'], ['note', '看这张便签 ›'], ['diary', '读这篇日记 ›']]);
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const form = $('wake-form');
const fields = form.elements;
const quietEnabledBox = $('wake-quiet-enabled');
const quietStartSelect = $('wake-quiet-start');
const quietEndSelect = $('wake-quiet-end');

let status;
let busy = '';
let reading = false;
let revision = 0;
let dirty = false;
let shownHistory;

$('wake-back').href += threadQuery;
$('wake-chat').href += threadQuery;

function fillHourSelect(select) {
  select.replaceChildren();
  for (let h = 0; h < 24; h++) {
    const val = String(h).padStart(2, '0') + ':00';
    select.add(new Option(val, val));
  }
}
function setSelectTime(select, value, fallback) {
  const target = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value || '') ? value : fallback;
  if (![...select.options].some(opt => opt.value === target)) {
    select.add(new Option(target, target));
  }
  select.value = target;
}
fillHourSelect(quietStartSelect);
fillHourSelect(quietEndSelect);

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function displayTime(value) {
  const date = Date.parse(value);
  return Number.isFinite(date) ? dateFormat.format(date) : '';
}

function resultHref(receipt, action) {
  const expectedPath = action === 'message' ? '/chat/' : '/diary/';
  if (typeof receipt?.href !== 'string' || !receipt.href.startsWith(expectedPath + '?')) return null;
  const url = new URL(receipt.href, location.origin);
  if (url.origin !== location.origin || url.pathname !== expectedPath) return null;
  if (action === 'message' && Number.isSafeInteger(receipt.id) && receipt.id > 0) {
    url.searchParams.set('message', receipt.id);
  }
  return url.pathname + url.search + url.hash;
}

function paintRun(run) {
  const item = document.createElement('li');
  item.className = 'wake-run-item';

  const head = document.createElement('div');
  head.className = 'wake-run-head';
  const title = run.status === 'running' ? '醒来中…' : run.status === 'failed' ? '这次醒来没有完成' :
    run.status === 'skipped' ? '这次没有醒来' : actionNames.get(run.action) ?? '醒来记录';
  head.append(element('strong', title, 'wake-run-title'));
  const when = displayTime(run.createdAt);
  if (when) head.append(element('span', when, 'wake-run-time'));
  item.append(head);

  const metaTags = [triggerNames.get(run.trigger), run.source?.model].filter(Boolean);
  if (metaTags.length) {
    const metaRow = document.createElement('div');
    metaRow.className = 'wake-run-meta';
    for (const text of metaTags) metaRow.append(element('span', text, 'wake-tag'));
    item.append(metaRow);
  }

  if (run.reason) item.append(element('p', run.reason, 'wake-run-text'));
  if (run.result?.excerpt) item.append(element('p', run.result.excerpt, 'wake-run-text'));

  const footer = document.createElement('div');
  footer.className = 'wake-run-footer';

  const href = resultHref(run.result, run.action);
  if (href) {
    const link = element('a', resultNames.get(run.action), 'wake-chip-link');
    link.href = href;
    footer.append(link);
  }
  if (Number.isSafeInteger(run.source?.topicId) && run.source.topicId > 0) {
    const link = element('a', '看当时聊的近况 ›', 'wake-chip-link');
    link.href = '/chat/?' + new URLSearchParams({ thread, message: run.source.topicId });
    footer.append(link);
  }
  if (run.usage) {
    const receipt = usageReceipt(run.usage);
    const detail = element('details', '', 'wake-receipt');
    detail.append(element('summary', receipt.label));
    const rows = element('dl', '');
    for (const [name, value] of receipt.rows) rows.append(element('dt', name), element('dd', value));
    detail.append(rows);
    footer.append(detail);
  }
  if (footer.childNodes.length) item.append(footer);
  return item;
}

function syncFormVisibility() {
  const mode = form.querySelector('input[name="wakeMode"]:checked')?.value || 'interval';
  const scheduleUnavailable = status?.scheduleAllowed === false;
  $('wake-interval-row').hidden = scheduleUnavailable || mode === 'self_only';
  const quietOn = quietEnabledBox.checked;
  $('wake-quiet-range').hidden = !quietOn;
  $('wake-quiet-hint').textContent = quietOn
    ? '免打扰期间不主动发聊天消息，仍可写便签或日记（新加坡/北京时间）'
    : '已关闭（手机睡眠模式自己静音，阿川随时可留言）';
}

function syncControls() {
  $('wake-run').disabled = !!(busy || status?.running || status?.paused);
  $('wake-resume').disabled = !!busy;
  $('wake-cancel-alarm').disabled = !!busy;
  $('wake-fields').disabled = !!busy;
  $('wake-save').disabled = !!busy;
}

function paint(next) {
  status = next;
  const running = next.running || busy === 'run';
  $('wake-current').textContent = running ? '阿川醒了，正在想做什么…'
    : next.paused ? '醒来安排暂时停了，点「恢复安排」可重新开启。'
    : next.waitForUser ? '阿川在等你回话。'
    : next.nextWakeAt ? '阿川定好了下一次醒来的小闹钟。'
    : '阿川正在休息。';

  if (next.limits && Number.isSafeInteger(next.dailyRunsUsed)) {
    const badge = $('wake-quota-badge');
    badge.hidden = false;
    badge.textContent = `今日 ${next.dailyRunsUsed} / ${next.limits.dailyRuns} 次`;
  }

  const proposed = next.scheduleAllowed === false && next.nextWakeSource === 'self';
  const nextTime = next.scheduleAllowed === false && !proposed ? '' : displayTime(next.nextWakeAt);
  const source = sourceNames.get(next.nextWakeSource);
  $('wake-alarm-box').hidden = !nextTime;
  $('wake-no-alarm').hidden = Boolean(nextTime);
  if (nextTime) {
    const prefix = proposed ? '阿川约好的小闹钟' : '下次醒来';
    $('wake-next').textContent = `${prefix} · ${nextTime}` + (source && !proposed ? `（${source}）` : '');
    const note = (next.nextWakeNote || '').trim();
    $('wake-next-note').hidden = !note;
    $('wake-next-note').textContent = note ? '小备忘：' + note : '';
  }

  $('wake-resume').hidden = !(next.paused || next.waitForUser);
  for (const id of ['wake-actions', 'wake-run-hint', 'wake-settings', 'wake-history']) $(id).hidden = false;

  const scheduleUnavailable = next.scheduleAllowed === false;
  fields.enabled.disabled = scheduleUnavailable && !next.settings.enabled;
  fields.intervalHours.disabled = scheduleUnavailable;
  $('wake-schedule-unavailable').hidden = !scheduleUnavailable;
  $('wake-once').hidden = !next.oneShotArmed;
  if (next.oneShotArmed) $('wake-schedule-unavailable').hidden = true;
  $('wake-schedule-controls').hidden = scheduleUnavailable && !next.settings.enabled;

  if (!dirty) {
    fields.enabled.checked = next.settings.enabled;
    fields.intervalHours.value = next.settings.intervalHours;
    const modeValue = next.settings.autoInterval === false ? 'self_only' : 'interval';
    const modeRadio = form.querySelector(`input[name="wakeMode"][value="${modeValue}"]`);
    if (modeRadio) modeRadio.checked = true;
    const hasQuiet = next.settings.quietStart !== next.settings.quietEnd;
    quietEnabledBox.checked = hasQuiet;
    setSelectTime(quietStartSelect, hasQuiet ? next.settings.quietStart : '23:00', '23:00');
    setSelectTime(quietEndSelect, hasQuiet ? next.settings.quietEnd : '08:00', '08:00');
  }
  syncFormVisibility();

  if (next.limits) {
    const { dailyRuns, perRunCalls } = next.limits;
    const daily = Number.isSafeInteger(next.dailyRunsUsed) ? `今天已用 ${next.dailyRunsUsed} / ${dailyRuns} 次` : `每天最多醒来 ${dailyRuns} 次`;
    $('wake-limits').textContent = `${daily}，每次最多调用模型 ${perRunCalls} 次。`;
  }
  const history = JSON.stringify(next.history);
  if (history !== shownHistory) {
    shownHistory = history;
    $('wake-empty').hidden = next.history.length > 0;
    $('wake-runs').replaceChildren(...next.history.map(paintRun));
  }
  syncControls();
}

function feedback(message, error = false) {
  $('wake-feedback').textContent = message;
  $('wake-feedback').toggleAttribute('data-error', error);
}

async function refresh() {
  if (reading || busy || document.hidden) return;
  reading = true;
  const snapshot = revision;
  try {
    const next = await gatewayRequest('wake' + threadQuery);
    if (snapshot === revision) paint(next);
  } catch (error) {
    if (!status && !busy) $('wake-current').textContent = error.notice || '暂时无法读取醒来状态。';
  } finally {
    reading = false;
  }
}

async function change(action, settings, success) {
  if (busy) return;
  revision++;
  busy = action;
  paint(status);
  feedback(action === 'run' ? '正在轻轻叫醒阿川…' : '正在保存…');
  try {
    status = await gatewayRequest('wake/' + action, { thread, ...settings });
    if (action === 'settings' && !settings.resume && settings.nextWakeAt !== null) dirty = false;
    feedback(status.run?.status === 'failed' ? '这次醒来没有完成，请查看记录。' : success);
  } catch (error) {
    feedback(error.notice || '暂时无法完成，请刷新状态后再试。', true);
  } finally {
    busy = '';
    paint(status);
    void refresh();
  }
}

if (document.documentElement.dataset.chatStore === 'gateway') {
  $('wake-run').onclick = () => change('run', {}, '这次醒来已记录。');
  $('wake-resume').onclick = () => change('settings', { resume: true }, '已恢复安排。');
  $('wake-cancel-alarm').onclick = () => change('settings', { nextWakeAt: null }, '已取消这次小闹钟。');
  form.oninput = () => { dirty = true; syncFormVisibility(); };
  form.onchange = () => { dirty = true; syncFormVisibility(); };
  form.onsubmit = event => {
    event.preventDefault();
    const canSetEnabled = status.scheduleAllowed !== false || (status.settings.enabled && !fields.enabled.checked);
    const mode = form.querySelector('input[name="wakeMode"]:checked')?.value || 'interval';
    const quietOn = quietEnabledBox.checked;
    change('settings', {
      ...(canSetEnabled && { enabled: fields.enabled.checked }),
      ...(status.scheduleAllowed !== false && { autoInterval: mode === 'interval' }),
      ...(!fields.intervalHours.disabled && { intervalHours: fields.intervalHours.valueAsNumber }),
      quietStart: quietOn ? quietStartSelect.value : '00:00',
      quietEnd: quietOn ? quietEndSelect.value : '00:00'
    }, '已保存安排。');
  };
  void refresh();
  setInterval(refresh, 10000);
  document.addEventListener('visibilitychange', refresh);
} else {
  $('wake-current').textContent = '醒来记录与安排可在本地房间查看。';
}
