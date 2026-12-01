import { gatewayRequest } from './gateway-adapter.js';
import { usageReceipt } from './usage-receipt.js';
import { windowLocation } from './window-location.js';

const $ = id => document.getElementById(id);
const thread = windowLocation('haven.gateway.last-window.v1').id;
const threadQuery = '?' + new URLSearchParams({ thread });
const actionNames = new Map([['message', '发了一条消息'], ['note', '留了一张便签'],
  ['diary', '写了一篇日记'], ['quiet', '安静待了一会儿']]);
const sourceNames = new Map([['default', '默认安排'], ['self', '阿川自己安排'], ['user', '手动安排']]);
const triggerNames = new Map([['manual', '手动唤醒'], ['scheduled', '按时醒来']]);
const resultNames = new Map([['message', '打开聊天窗口'], ['note', '打开便签'], ['diary', '打开日记']]);
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const form = $('wake-form');
const fields = form.elements;
let status;
let busy = '';
let reading = false;
let revision = 0;
let dirty = false;
let shownHistory;

$('wake-back').href += threadQuery;
$('wake-chat').href += threadQuery;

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
  const item = element('li', '');
  const title = run.status === 'running' ? '醒来中' : run.status === 'failed' ? '这次醒来没有完成' :
    run.status === 'skipped' ? '这次没有醒来' : actionNames.get(run.action) ?? '醒来记录';
  item.append(element('strong', title));
  const context = [displayTime(run.createdAt), triggerNames.get(run.trigger), run.source?.route,
    run.source?.model].filter(Boolean).join(' · ');
  if (context) item.append(element('span', context, 'wake-meta'));
  if (run.reason) item.append(element('p', run.reason));
  if (run.result?.excerpt) item.append(element('p', run.result.excerpt));

  const href = resultHref(run.result, run.action);
  if (href) {
    const link = element('a', resultNames.get(run.action), 'wake-result');
    link.href = href;
    item.append(link);
  }
  if (Number.isSafeInteger(run.source?.topicId) && run.source.topicId > 0) {
    const link = element('a', '打开本次近况里的聊天', 'wake-result');
    link.href = '/chat/?' + new URLSearchParams({ thread, message: run.source.topicId });
    item.append(link);
  }
  if (run.usage) {
    const receipt = usageReceipt(run.usage);
    const detail = element('details', '', 'wake-receipt');
    detail.append(element('summary', receipt.label));
    const rows = element('dl', '');
    for (const [name, value] of receipt.rows) rows.append(element('dt', name), element('dd', value));
    detail.append(rows);
    item.append(detail);
  }
  return item;
}

function syncControls() {
  $('wake-run').disabled = !!(busy || status?.running || status?.paused);
  $('wake-resume').disabled = !!busy;
  $('wake-fields').disabled = !!busy;
  $('wake-save').disabled = !!busy;
}

function paint(next) {
  status = next;
  const running = next.running || busy === 'run';
  $('wake-current').textContent = running ? '阿川醒了，正在想做什么。' : next.paused ? '醒来安排暂时停了。' :
    next.waitForUser ? '阿川在等你。' : '阿川正在休息。';
  const proposed = next.scheduleAllowed === false && next.nextWakeSource === 'self';
  const nextTime = next.scheduleAllowed === false && !proposed ? '' : displayTime(next.nextWakeAt);
  const source = sourceNames.get(next.nextWakeSource);
  const nextLabel = proposed ? '阿川提议下次醒来' : '下次醒来';
  $('wake-next').textContent = nextTime ? nextLabel + ' · ' + nextTime + (source && !proposed ? '（' + source + '）' : '') : '暂未安排下次醒来。';
  $('wake-next').hidden = false;
  $('wake-resume').hidden = !(next.paused || next.waitForUser);
  for (const id of ['wake-actions', 'wake-run-hint', 'wake-settings', 'wake-history']) $(id).hidden = false;
  const scheduleUnavailable = next.scheduleAllowed === false;
  fields.enabled.disabled = scheduleUnavailable && !next.settings.enabled;
  fields.intervalHours.disabled = scheduleUnavailable;
  $('wake-schedule-unavailable').hidden = !scheduleUnavailable;
  $('wake-schedule-controls').hidden = scheduleUnavailable && !next.settings.enabled;
  $('wake-interval-row').hidden = scheduleUnavailable;

  if (!dirty) {
    fields.enabled.checked = next.settings.enabled;
    fields.intervalHours.value = next.settings.intervalHours;
    fields.quietStart.value = next.settings.quietStart;
    fields.quietEnd.value = next.settings.quietEnd;
  }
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
  feedback(action === 'run' ? '唤醒中…' : '正在保存…');
  try {
    status = await gatewayRequest('wake/' + action, { thread, ...settings });
    if (action === 'settings' && !settings.resume) dirty = false;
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
  form.oninput = () => { dirty = true; };
  form.onsubmit = event => {
    event.preventDefault();
    const canSetEnabled = status.scheduleAllowed !== false || (status.settings.enabled && !fields.enabled.checked);
    change('settings', { ...(canSetEnabled && { enabled: fields.enabled.checked }),
      ...(!fields.intervalHours.disabled && { intervalHours: fields.intervalHours.valueAsNumber }),
      quietStart: fields.quietStart.value, quietEnd: fields.quietEnd.value }, '已保存安排。');
  };
  void refresh();
  setInterval(refresh, 10000);
  document.addEventListener('visibilitychange', refresh);
} else {
  $('wake-current').textContent = '醒来记录与安排可在本地房间查看。';
}
