// Adapted from StarFold146/nyx app.js: build, quote, message timestamps,
// context-menu/long-press handling, auto-growing input and IME-safe submit.
// Noncommercial use under CC BY-NC 4.0. See /credits.html.
import { acceptedFiles, readLocalFile, validLocalFile, mediaOf } from './local-file.mjs';
import { outbox } from './chat-outbox.js';
import { captureDeviceContext, prewarmDeviceContext } from './device-context.js';
import { chatService } from './service.js';
import { usageReceipt } from './usage-receipt.js';
import { avatarButton } from './avatars.js';
import { getNote, saveMessage } from './pocket-store.js';
import { randomUUIDv4 } from './random-id.js';
import { liveToolStep, receiptStepTitle, summarizeToolTrace } from './tool-trace.js';
import { initInstructions } from './instructions.js';
import { gatewayRequest } from './gateway-adapter.js';

const $ = id => document.getElementById(id);
let room = null;
let busy = false;
let locationNoticeShown = false;
let activeStream = null;
let outgoing = [], sendingBatch = false, paused = false, timer, due = 0;
let writes = Promise.resolve();
const composer = $('composer');
const say = $('say');
const log = $('messages');
const picker = $('model');
const quoteChip = $('quote-chip');
const attachmentChip = $('attachment-chip');
const cameraDialog = $('camera-capture');
const cameraPreview = $('camera-preview');
const cameraFrame = $('camera-frame');
const cameraStatus = $('camera-capture-status');
const cameraShutter = $('camera-shutter');
const cameraNative = $('camera-native');
const touchInput = matchMedia('(pointer: coarse)').matches;
const chatScope = chatService.persistent ? 'gateway' : 'preview';
const memoryLab = document.documentElement.hasAttribute('data-memory-lab');
const providerLab = document.documentElement.hasAttribute('data-provider-lab');
const liveLab = document.documentElement.hasAttribute('data-live-lab');
const instructionsUI = initInstructions({
  getThread: () => room?.thread,
  enabled: chatService.persistent && !memoryLab && !providerLab,
  onOpen: () => dismissPanel(),
  onChange: () => { if ($('context-dialog')?.open) refreshBudgetPreview(); }
});
const chatParams = new URLSearchParams(location.search);
const requestedNote = chatParams.get('note');
const requestedMessage = chatParams.get('message');
const continueNote = chatParams.get('continue') === '1';
$('back-to-pocket').hidden = requestedNote === null;
const drafts = new Map();
const issues = new Map();
let quote = null;
let media = '';
let playing = null;
let reading = null;
const speech = window.speechSynthesis;
speech?.getVoices(); // Some engines populate the installed voice list asynchronously.
let feedbackTimer;
function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function icon(key) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-' + key);
  svg.append(use);
  return svg;
}
function control(label, action, glyph) {
  const button = element('button', '', glyph ? '' : label);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  if (glyph) button.append(icon(glyph));
  button.onclick = action;
  return button;
}
function toast(text) {
  $('feedback').textContent = text;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { $('feedback').textContent = ''; }, 1800);
}
function storeStatus(message, retry, { retryLabel = '重试', dismiss = true } = {}) {
  $('store-status').hidden = !message;
  $('store-message').textContent = message;
  const button = $('store-retry');
  button.textContent = retryLabel;
  button.hidden = !retry;
  button.onclick = retry || null;
  const close = $('store-dismiss');
  close.hidden = !message || !dismiss;
  close.onclick = () => {
    confirmationWatch++;
    if (room) issues.delete(room.thread);
    storeStatus('');
    if (typeof dismiss === 'function') dismiss();
    else if (paused && !outgoing.length) { paused = false; scheduleBatch(); }
  };
}
function stopActiveReply() {
  const current = activeStream;
  if (!current) return;
  if (current.requestId && chatService.cancel) {
    chatService.cancel(current.thread ?? room?.thread, current.requestId);
  }
  current.controller.abort();
}
function setBusy(value, lockDraft = true) {
  busy = value;
  const locked = busy || !room;
  for (const control of [$('send'), $('attach'), picker, $('model-pill'), quoteChip, attachmentChip,
    $('new-window'), $('kit-instructions'), $('kit-context'), $('context-budget'), $('cache-mode'), $('default-window-key')]) {
    control.disabled = locked;
  }
  if (sendingBatch && room) {
    for (const control of [$('send'), $('attach'), quoteChip, attachmentChip]) control.disabled = false;
  }
  $('open-windows').disabled = busy;
  say.readOnly = !room || (busy && lockDraft && !sendingBatch);
  if (!busy) scheduleBatch();
}
async function writeChat(action, failure, retry, { preserveIssue = false, allowTyping = false } = {}) {
  if (!room || busy) return;
  setBusy(true, !allowTyping && !preserveIssue);
  if (!preserveIssue || issues.get(room.thread)?.operation === failure) issues.delete(room.thread);
  storeStatus('');
  try {
    await action();
    const issue = issues.get(room.thread);
    if (issue) storeStatus(issue.message, issue.retry);
  }
  catch (error) {
    if (error?.name === 'AbortError') {
      toast('已停止回复');
      return;
    }
    const rejected = error.status >= 400 && error.status < 500 && !error.retryable;
    const issue = { operation: failure, route: room.route, message: error.notice || failure, retry: rejected ? null : retry };
    issues.set(room.thread, issue);
    storeStatus(issue.message, issue.retry);
  }
  finally {
    setBusy(false);
    if (room) { picker.value = room.model; syncModelLabel(); }
  }
}
function hm(ts) {
  const d = new Date(ts);
  return isNaN(d) ? '' : String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function audioTime(seconds) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}
function setReadingButton(button, active) {
  button.setAttribute('aria-pressed', String(active));
  button.title = active ? '停止朗读' : '朗读消息';
  button.setAttribute('aria-label', button.title);
  button.replaceChildren(icon(active ? 'stop' : 'read'));
}
function stopReading() {
  if (!reading) return;
  const { button, audio } = reading;
  reading = null;
  setReadingButton(button, false);
  if (audio) audio.pause();
  else speech?.cancel();
}
function readAloud(text, button) {
  const toggleOff = reading?.button === button;
  stopReading();
  if (toggleOff) return;
  const voice = speech?.getVoices().find(v => v.localService && /^(zh|cmn)([-_]|$)/i.test(v.lang));
  playing?.pause();
  const session = { button };
  reading = session;
  setReadingButton(button, true);
  const finish = failed => {
    if (reading !== session) return;
    reading = null;
    setReadingButton(button, false);
    if (failed) toast('设备暂时无法朗读这条消息。');
  };
  const playRecording = () => {
    if (reading !== session) return;
    const src = chatService.readingFor(text);
    if (!src) {
      finish(true);
      return;
    }
    const audio = new Audio(src);
    session.audio = audio;
    audio.onended = () => finish(false);
    audio.onerror = () => finish(true);
    audio.play().catch(() => finish(true));
  };
  if (!voice || !window.SpeechSynthesisUtterance) {
    playRecording();
    return;
  }
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.voice = voice;
  utterance.lang = voice.lang;
  session.utterance = utterance;
  utterance.onend = () => finish(false);
  utterance.onerror = playRecording;
  try { speech.speak(utterance); }
  catch { playRecording(); }
}
window.addEventListener('pagehide', stopReading);
function caption(m) {
  return m.text || m.meta?.attachments?.[0]?.name || '';
}
// A non-modal dialog keeps the input and scroller active behind the anchored panel.
let panel = null;
function dismissPanel() {
  if (!panel) return;
  const { dialog, anchor } = panel;
  panel = null;
  anchor.setAttribute('aria-expanded', 'false');
  dialog.close();
  if (dialog.id === 'composer-kit' || dialog.id === 'model-menu') requestAnimationFrame(updateComposer);
}
function openPanel(dialog, anchor) {
  const same = panel?.dialog === dialog && panel.anchor === anchor;
  dismissPanel();
  if (same) return;
  panel = { dialog, anchor };
  anchor.setAttribute('aria-expanded', 'true');
  dialog.show();
  positionPanel();
}
function positionPanel() {
  if (!panel) return;
  const { dialog, anchor } = panel;
  const rect = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const left = (viewport?.offsetLeft || 0) + 8;
  const top = (viewport?.offsetTop || 0) + 8;
  const right = left + (viewport?.width || innerWidth) - 16;
  const bottom = top + (viewport?.height || innerHeight) - 16;
  if (dialog.id === 'composer-kit') {
    dialog.style.maxHeight = Math.max(100, Math.max(rect.top - top, bottom - rect.bottom) - 6) + 'px';
  } else if (dialog.id === 'model-menu') {
    dialog.style.maxHeight = Math.max(120, Math.min(360, Math.max(rect.top - top, bottom - rect.bottom) - 8)) + 'px';
  }
  const box = dialog.getBoundingClientRect();
  const below = dialog.id === 'alarm-popover' ? rect.bottom - 1 : rect.bottom + 5;
  const above = rect.top - box.height - 5;
  const preferAbove = (dialog.id === 'usage-details' || dialog.id === 'model-menu') && above >= top;
  const y = preferAbove || below + box.height > bottom ? above : below;
  const x = rect.left + rect.width / 2 > (left + right) / 2 ? rect.right - box.width : rect.left;
  const clampedX = Math.max(left, Math.min(x, right - box.width));
  dialog.style.left = clampedX + 'px';
  dialog.style.top = Math.max(top, Math.min(y, bottom - box.height)) + 'px';
  if (dialog.id === 'alarm-popover') {
    const anchorCenter = rect.left + rect.width / 2 - clampedX;
    dialog.style.setProperty('--alarm-string-x', Math.max(32, Math.min(box.width - 32, anchorCenter)) + 'px');
  }
}
document.addEventListener('pointerdown', event => {
  if (panel && !panel.dialog.contains(event.target) && !panel.anchor.contains(event.target)) dismissPanel();
}, true);
document.addEventListener('keydown', event => {
  if (panel && event.key === 'Escape') {
    event.preventDefault();
    const anchor = panel.anchor;
    dismissPanel();
    anchor.focus({ preventScroll: true });
  }
});
document.addEventListener('focusin', event => {
  if (panel && !panel.dialog.contains(event.target) && !panel.anchor.contains(event.target)) dismissPanel();
});
log.addEventListener('scroll', dismissPanel, { passive: true });
window.addEventListener('resize', positionPanel);
window.visualViewport?.addEventListener('resize', positionPanel);
window.visualViewport?.addEventListener('scroll', positionPanel);
for (const dialog of [$('choices'), $('settings'), $('composer-kit'), $('model-menu'), $('alarm-popover'), $('memory-details'), $('usage-details')]) {
  dialog.addEventListener('close', () => {
    if (!dialog.open && panel?.dialog === dialog) dismissPanel();
  });
}
$('close-usage').onclick = $('close-memory').onclick = () => {
  const anchor = panel?.anchor;
  dismissPanel();
  anchor?.focus({ preventScroll: true });
};
function personaVersionLabel(m) {
  return Number.isSafeInteger(m.meta?.personaVersion) ? 'v' + m.meta.personaVersion : '未记录';
}
function usageButton(m) {
  const receipt = usageReceipt(m.meta.usage, !chatService.persistent);
  const button = control(receipt.label, () => {
    const details = $('usage-content');
    details.replaceChildren();
    const rows = [...receipt.rows];
    if (chatService.persistent) rows.push(['角色档案', personaVersionLabel(m)]);
    if (rows.length) {
      const list = element('dl', 'usage-list');
      for (const [name, value] of rows) list.append(element('dt', '', name), element('dd', '', value));
      details.append(list);
    }
    if (receipt.note) details.append(element('p', 'usage-note', receipt.note));
    openPanel($('usage-details'), button);
  });
  button.className = 'usage-button';
  button.setAttribute('aria-label', '本条回复用量，' + receipt.label);
  button.setAttribute('aria-controls', 'usage-details');
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  return button;
}
function appendMemoryReceipt(content, tool, opening = false, compact = false) {
  if (tool.scope === 'web') {
    const safeLink = (href, label) => {
      try {
        const parsed = new URL(href);
        if (!['http:', 'https:'].includes(parsed.protocol)) return null;
        const link = element('a', 'receipt-caption', label || parsed.hostname);
        link.href = parsed.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        return link;
      } catch { return null; }
    };
    if (tool.name === 'web_search') {
      const status = { ok: '找到网页', empty: '没有搜到结果', error: '搜索未完成' }[tool.status] || '结果待核对';
      content.append(element('p', 'receipt-status', ['公开联网', tool.engine, status].filter(Boolean).join(' · ')));
      if (!compact && tool.query) content.append(element('p', 'receipt-caption', '搜索「' + tool.query + '」'));
      if (tool.notice) content.append(element('p', 'receipt-caption', tool.notice));
      for (const item of tool.results ?? []) {
        const link = safeLink(item.url, item.title || item.url);
        if (link) content.append(link);
        if (item.snippet) content.append(element('blockquote', '', item.snippet));
      }
      return;
    }
    const status = { ok: '已读取正文', empty: '正文为空', error: '未能打开' }[tool.status] || '结果待核对';
    content.append(element('p', 'receipt-status', '网页阅读 · ' + status));
    const link = safeLink(tool.url, tool.title || tool.url);
    if (link) content.append(link);
    if (tool.notice) content.append(element('p', 'receipt-caption', tool.notice));
    if (tool.excerpt) content.append(element('blockquote', '', tool.excerpt));
    return;
  }
  if (tool.scope === 'wake') {
    const label = tool.status === 'ok'
      ? (tool.action === 'cancelled' ? '小闹钟 · 已取消' : '小闹钟 · 已约好')
      : '小闹钟 · 未能设好';
    content.append(element('p', 'receipt-status', label));
    if (tool.nextWakeAt) {
      const parsed = new Date(tool.nextWakeAt);
      const formatted = Number.isNaN(parsed.getTime()) ? tool.nextWakeAt
        : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(parsed);
      content.append(element('p', 'receipt-caption', '约好时间：' + formatted));
    }
    if (tool.note) content.append(element('blockquote', '', tool.note));
    if (tool.notice) content.append(element('p', 'receipt-caption', tool.notice));
    return;
  }
  if (tool.scope === 'pocket') {
    const status = { ok: '已找到', success: '已找到', empty: '没有匹配的纸条', error: '查询失败', failure: '查询失败', uncertain: '结果待核对' }[tool.status] || '状态待核对';
    content.append(element('p', 'receipt-status', ['回头聊', tool.action || tool.name || '工具回执', status].filter(Boolean).join(' · ')));
    if (tool.query) content.append(element('p', 'receipt-caption', '查询词「' + tool.query + '」'));
    if (typeof tool.output === 'string' && tool.output.trim()) {
      content.append(element('p', 'receipt-caption', '纸条回执'), element('blockquote', '', tool.output));
    }
    return;
  }
  if (tool.name === 'verbatim_search') {
    const status = tool.status === 'error' && (tool.reason === 'invalid_history_query' || tool.notice?.startsWith('请给一个主题或有效的日期范围'))
      ? '查询参数无效' : ({ok:'找到原文',empty:'没有匹配',error:'查询失败'}[tool.status] || '结果待核对');
    content.append(element('p', 'receipt-status', '聊天原话 · ' + status));
    const method = {time:'按时间查找',hybrid:'关键词与本机向量',lexical:'按关键词查找'}[tool.mode];
    const range = [tool.start_time, tool.end_time].filter(Boolean).join(' — ');
    if (compact) {
      const metaLine = [method, range].filter(Boolean).join(' · ');
      if (metaLine) content.append(element('p', 'receipt-caption', metaLine));
    } else {
      if (tool.query) content.append(element('p', 'receipt-caption', '查询词「' + tool.query + '」'));
      if (method) content.append(element('p','receipt-caption',method));
      if (range) content.append(element('p','receipt-caption',range));
    }
    if (tool.notice) content.append(element('p','receipt-caption',tool.notice));
    for (const hit of tool.hits ?? []) {
      const source = hit.source === 'haven' ? '小屋聊天' : hit.alternate ? '搬家前的聊天 · 其他分支' : '搬家前的聊天';
      content.append(element('p','receipt-caption',[source,hit.start_time || '日期未知',hit.end_time !== hit.start_time && hit.end_time,hit.timezone].filter(Boolean).join(' · ')));
      for (const msg of hit.messages ?? []) {
        const who = msg.role === 'user' ? 'Iris' : 'Adrian';
        const quote = element('blockquote', '', who + ' · ');
        const query = tool.query?.trim();
        const at = query ? msg.text.toLowerCase().indexOf(query.toLowerCase()) : -1;
        if (at < 0) quote.append(msg.text);
        else quote.append(msg.text.slice(0, at), element('mark', '', msg.text.slice(at, at + query.length)), msg.text.slice(at + query.length));
        content.append(quote,element('p','receipt-id',
          msg.file ? msg.file + ' · ' + msg.pointer : hit.thread + ' · 消息 ' + msg.id));
      }
    }
    if (tool.excerpt) content.append(element('blockquote', '', tool.excerpt), element('p', 'receipt-id', tool.file + ' · ' + tool.pointer));
    return;
  }
  if (tool.scope === 'calendar') {
    if (tool.name === 'calendar_reply' || tool.name === 'calendar_note') {
      const note = tool.name === 'calendar_note';
      const action = note ? '已留下署名便签' : '已写入阿川的日记本 · 纸星';
      content.append(element('p', 'receipt-status', ['日历手账', tool.date, tool.status === 'ok' ? action : '写入待核对'].filter(Boolean).join(' · ')));
      if (tool.output) content.append(element('blockquote', '', tool.output));
      if (tool.status === 'ok' && /^\d{4}-\d{2}-\d{2}$/.test(tool.date)) {
        const day = element('a', 'receipt-caption', note ? '看这张便签 ›' : '翻到这天的日记 ›');
        const anchor = Number.isSafeInteger(tool.noteId) ? '#signed-note-' + tool.noteId : '#signed-notes';
        const params = new URLSearchParams({ date: tool.date });
        const thread = new URLSearchParams(location.search).get('thread');
        if (thread) params.set('fromThread', thread);
        day.href = '/diary/?' + params + (note ? anchor : '&view=day#star-heading');
        content.append(day);
      }
      return;
    }
    const category = { meals: '餐食', period: '经期', notes: '阿川的便签' }[tool.category];
    const status = { ok: '已读取', empty: '这天还没记', error: '未能读取', uncertain: '结果待核对' }[tool.status];
    content.append(element('p', 'receipt-status', ['日历手账', tool.date, category, status].filter(Boolean).join(' · ')));
    if (tool.output) content.append(element('blockquote', '', tool.output));
    return;
  }
  const action = opening ? '开窗浮现' : ({ hold: '写入', breath: '主动浮现', breath_search: '查找', dream: '做梦' }[tool.name] || tool.name);
  const status = { ok: '已收到回执', empty: tool.name === 'breath' ? '没有浮现的记忆' : '没有匹配的记忆',
    error: '未完成', uncertain: '结果待核对', budget: '本轮预算不足，未附摘录' }[tool.status];
  const origin = { synthetic: 'Ombre 隔离库', personal: 'Ombre 真实库' }[tool.scope] || 'Ombre';
  content.append(element('p', 'receipt-status', [origin, action, status].filter(Boolean).join(' · ')));
  if (tool.scope === 'personal' && action !== tool.name) content.append(element('code', 'receipt-id', tool.name));
  if (tool.query) content.append(element('p', 'receipt-caption', '查询词「' + tool.query + '」'));
  if (tool.domain) content.append(element('p', 'receipt-caption', '主题域「' + tool.domain + '」'));
  if (tool.matchedQuery) content.append(element('p', 'receipt-caption', '命中词「' + tool.matchedQuery + '」'));
  if (tool.archived || tool.semantic) content.append(element('p', 'receipt-caption', tool.archived ? '归档的历史记录' : '语义关联'));
  if (tool.excerpt) content.append(element('p', 'receipt-caption', '记忆库摘录'), element('blockquote', '', tool.excerpt));
  if (tool.bucketId) content.append(element('p', 'receipt-id', '记忆编号 ' + tool.bucketId));
  for (const hit of tool.alsoFound ?? []) {
    content.append(element('blockquote', '', hit.excerpt), element('p', 'receipt-id', '记忆编号 ' + hit.bucketId));
  }
  if (tool.output) content.append(element('p', 'receipt-caption', '工具返回摘录'), element('blockquote', '', tool.output));
}
function showMemoryDetails(anchor, tools, refs, archiveMode, opening) {
  $('memory-title').textContent = anchor.getAttribute('aria-label');
  const content = $('memory-content');
  content.replaceChildren();
  const receipts = opening ? [opening, ...tools] : tools;
  const firstMatch = receipts.find(tool => tool.name === 'verbatim_search' && tool.status === 'ok');
  for (const tool of receipts) {
    const body = element('div', 'receipt-body');
    appendMemoryReceipt(body, tool, tool === opening);
    const panel = element('details', 'receipt-group');
    const heading = body.firstElementChild;
    const summary = element('summary', '', heading.textContent);
    heading.remove();
    if (tool.query) summary.append(element('span', 'receipt-query', '「' + tool.query + '」'));
    panel.open = tool === (firstMatch || receipts[0]);
    panel.append(summary, body);
    content.append(panel);
  }
  if (archiveMode === 'hybrid' || archiveMode === 'lexical') {
    const method = archiveMode === 'hybrid' ? '语义和文字匹配' : '文字匹配';
    content.append(element('p', 'receipt-caption', '聊天原文 · ' + method));
  } else if (refs.length && (tools.length || opening)) content.append(element('p', 'receipt-caption', '原话摘录'));
  for (const ref of refs) {
    const characters = Array.from(ref.excerpt.trim());
    const text = characters.length > 96 ? characters.slice(0, 96).join('') + '…' : characters.join('');
    content.append(element('blockquote', '', text));
  }
  openPanel($('memory-details'), anchor);
}
function buildTracePill(tools, refs, archiveMode, opening) {
  const wrap = element('div', 'trace-wrap');
  const pill = element('button', 'trace-pill');
  pill.type = 'button';
  pill.setAttribute('aria-expanded', 'false');
  const dot = element('span', 'trace-pill-dot');
  dot.setAttribute('aria-hidden', 'true');
  const label = element('span', 'trace-pill-label', summarizeToolTrace(tools, opening, refs));
  const caret = element('span', 'trace-pill-caret', '▾');
  caret.setAttribute('aria-hidden', 'true');
  pill.append(dot, label, caret);

  const drawer = element('div', 'trace-drawer');
  drawer.hidden = true;
  let built = false;
  const circled = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
  pill.onclick = () => {
    const open = drawer.hidden;
    if (open && !built) {
      built = true;
      const receipts = opening ? [opening, ...tools] : tools;
      const firstMatch = receipts.find(tool => tool.name === 'verbatim_search' && tool.status === 'ok');
      for (const [index, tool] of receipts.entries()) {
        const isOpening = tool === opening;
        const step = receiptStepTitle(tool, isOpening);
        const body = element('div', 'receipt-body');
        appendMemoryReceipt(body, tool, isOpening, true);
        const heading = body.firstElementChild;
        if (heading?.classList.contains('receipt-status')) heading.remove();
        const panel = element('details', 'trace-step-group');
        const summary = element('summary', 'trace-step-summary');
        const prefix = receipts.length > 1 ? (circled[index] ?? `${index + 1}.`) : (step.failed ? '!' : '✓');
        summary.append(element('span', step.failed ? 'trace-warn' : 'trace-check', prefix));
        summary.append(element('span', 'trace-step-title', step.label));
        if (step.badge) summary.append(element('span', 'trace-badge', step.badge));
        if (tool.query) summary.append(element('span', 'receipt-query', '「' + tool.query + '」'));
        panel.open = tool === (firstMatch || receipts[0]);
        panel.append(summary, body);
        drawer.append(panel);
      }
      if (archiveMode === 'hybrid' || archiveMode === 'lexical') {
        const method = archiveMode === 'hybrid' ? '语义和文字匹配' : '文字匹配';
        drawer.append(element('p', 'receipt-caption', '聊天原文 · ' + method));
      } else if (refs.length && (tools.length || opening)) {
        drawer.append(element('p', 'receipt-caption', '原话摘录'));
      }
      for (const ref of refs) {
        const characters = Array.from(ref.excerpt.trim());
        const text = characters.length > 96 ? characters.slice(0, 96).join('') + '…' : characters.join('');
        drawer.append(element('blockquote', '', text));
      }
    }
    drawer.hidden = !open;
    pill.setAttribute('aria-expanded', String(open));
    caret.textContent = open ? '▴' : '▾';
  };
  wrap.append(pill, drawer);
  return wrap;
}
function showChoices(title, items, anchor) {
  $('choice-title').textContent = title;
  $('choice-list').replaceChildren(...items.map(([label, run, glyph]) => {
    const button = control(label, () => { dismissPanel(); run(); }, glyph);
    if (glyph) button.append(label);
    return button;
  }));
  openPanel($('choices'), anchor);
}
function setQuote(value, focus = true) {
  quote = value;
  quoteChip.hidden = !value;
  quoteChip.textContent = value ? '×　引用 ' + value.who + ' · ' + value.text : '';
  if (value && focus) say.focus();
  updateComposer();
}
function quoteMessage(m) {
  if (busy && !sendingBatch) return;
  setQuote({ id: m.id, who: m.from === 'human' ? 'Iris' : 'Adrian', text: caption(m).slice(0, 120) });
}
async function copy(m) {
  const text = caption(m);
  if (navigator.clipboard) {
    try { await navigator.clipboard.writeText(text); toast('已复制'); return; }
    catch { /* Try selection-based copying on older WebViews. */ }
  }
  const field = element('textarea');
  field.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  field.value = text;
  document.body.append(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  toast(copied ? '已复制' : '请长按文字复制');
}
function retryMessage(m) {
  return writeChat(async () => {
    const row = log.querySelector('[data-id="' + m.id + '"]');
    if (!row) return;
    row.classList.add('regenerating');
    let updated;
    try { updated = await withReplyStream(row, stream => chatService.regenerate(m.id, stream), Boolean(m.meta?.chatBubbles)); }
    finally { row.classList.remove('regenerating'); }
    if (!updated) return;
    const index = room.messages.findIndex(message => message.id === m.id);
    if (index >= 0) room.messages[index] = updated;
    const hadFocus = row.contains(document.activeElement);
    if (reading && row.contains(reading.button)) stopReading();
    if (playing && row.contains(playing)) { playing.pause(); playing = null; }
    const replacement = build(updated);
    row.replaceWith(replacement);
    if (hadFocus) replacement.querySelector('.message-actions button').focus({ preventScroll: true });
    if (updated.meta.attachments.some(a => a.kind === 'audio')) toast('已重新生成语音');
  }, '未能确认重新生成的结果。', () => retryMessage(m), { allowTyping: true });
}
async function keepForLater(message) {
  try {
    const { created } = await saveMessage(chatScope, message);
    toast(created ? '已放进客厅的回头聊' : '这条已经在回头聊里了');
  } catch {
    toast('纸条暂时没能保存，请再试一次。');
  }
}
function menu(m, anchor) {
  const line = { 'home-fixture': '合成 API · ', mock: '模拟 · ' }[m.meta.provider] || '';
  const personaTag = m.from === 'ai' && chatService.persistent ? ' · 档案 ' + personaVersionLabel(m) : '';
  const source = m.from === 'ai' ? 'Adrian · ' + line + m.meta.model + personaTag : 'Iris';
  const items = [];
  if (m.from === 'ai') items.push(['重试', () => retryMessage(m), 'retry']);
  items.push(['放进回头聊', () => keepForLater(m), 'keep'],
    ['引用', () => quoteMessage(m), 'quote'], ['复制', () => copy(m), 'copy']);
  showChoices(hm(m.ts) + ' · ' + source, items, anchor);
}
function addGestureMenu(node, m) {
  let timer, sx, sy;
  let heldPhoto = false;
  const stop = () => clearTimeout(timer);
  const interactiveMediaControl = target => target.closest('button:not(.photo-button),input');
  node.tabIndex = 0;
  node.setAttribute('aria-haspopup', 'dialog');
  node.onkeydown = ev => {
    if (ev.target !== node || !['Enter', 'ContextMenu'].includes(ev.key)) return;
    ev.preventDefault();
    menu(m, node);
  };
  node.oncontextmenu = ev => {
    if (interactiveMediaControl(ev.target)) return;
    ev.preventDefault();
    heldPhoto = !!ev.target.closest('.photo-button');
    stop();
    if (!$('choices').open) menu(m, node);
  };
  node.addEventListener('pointerdown', ev => {
    heldPhoto = false;
    if (interactiveMediaControl(ev.target)) return;
    const isPhoto = !!ev.target.closest('.photo-button');
    sx = ev.clientX;
    sy = ev.clientY;
    stop();
    timer = setTimeout(() => {
      heldPhoto = isPhoto;
      if (!$('choices').open) menu(m, node);
    }, 520);
  });
  node.addEventListener('click', ev => {
    if (heldPhoto && ev.detail && ev.target.closest('.photo-button')) {
      heldPhoto = false;
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  node.addEventListener('pointermove', ev => {
    if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 8) stop();
  });
  for (const event of ['pointerup', 'pointercancel', 'pointerleave']) node.addEventListener(event, stop);
  node.ondblclick = ev => {
    if (!ev.target.closest('button,input')) quoteMessage(m);
  };
}
function imageCard(a) {
  const button = control('查看图片：' + a.name, () => {
    $('large-photo').src = a.src;
    $('large-photo').alt = a.name;
    $('photo').showModal();
  });
  button.className = 'photo-button';
  button.replaceChildren();
  const img = element('img');
  img.src = a.src;
  img.alt = a.name;
  button.append(img);
  return button;
}
function voiceCard(a) {
  const audio = element('audio');
  audio.src = a.src;
  audio.preload = 'metadata';
  const row = element('div', 'voice');
  const play = control('播放声音样例', async () => {
    if (!audio.paused) return audio.pause();
    stopReading();
    if (playing !== audio) playing?.pause();
    playing = audio;
    try { await audio.play(); }
    catch { toast('声音样例暂时无法播放'); }
  });
  play.textContent = '▶';
  const seek = element('input');
  seek.type = 'range';
  seek.min = '0';
  seek.step = '0.1';
  seek.value = '0';
  seek.disabled = true;
  seek.setAttribute('aria-label', '播放进度');
  const display = element('output', '', '—');
  const sync = () => {
    if (!Number.isFinite(audio.duration)) return;
    seek.disabled = false;
    seek.max = audio.duration;
    seek.value = audio.currentTime;
    display.textContent = audioTime(audio.currentTime && !audio.ended ? audio.currentTime : audio.duration);
    play.textContent = audio.paused ? '▶' : 'Ⅱ';
    play.setAttribute('aria-label', audio.paused ? '播放声音样例' : '暂停声音样例');
  };
  for (const event of ['play', 'pause', 'ended', 'loadedmetadata', 'timeupdate']) audio.addEventListener(event, sync);
  seek.oninput = () => { audio.currentTime = Number(seek.value); };
  row.append(audio, play, seek, display);
  return row;
}
// Adapted from Nyx ta/chat.js scrollToPara / jumpTo: leave the following
// conversation visible below the source and mark the exact message.
function focusSource(row, smooth) {
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
  const viewport = log.getBoundingClientRect();
  const top = log.scrollTop + row.getBoundingClientRect().top - viewport.top - viewport.height / 3;
  const animate = smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  log.scrollTo({ top, behavior: animate ? 'smooth' : 'instant' });
}
async function returnToNote() {
  let note;
  try {
    note = await getNote(requestedNote);
  } catch {
    storeStatus('暂时读不到这张纸条。', returnToNote);
    return;
  }
  if (!note) {
    storeStatus('这张纸条找不到了。');
    return;
  }
  if (continueNote && typeof note.text === 'string' && note.text.trim()) {
    const marker = '想接着聊这张纸条：\n' + note.text;
    const state = history.state && typeof history.state === 'object' ? history.state : {};
    const alreadyAdded = state.pocketContinueNote === note.id;
    if (!alreadyAdded) {
      const current = say.value.trim();
      if (!current) say.value = marker;
      else if (!current.includes(marker)) say.value = say.value.trimEnd() + '\n\n' + marker;
      history.replaceState({ ...state, pocketContinueNote: note.id }, '', location.href);
    }
    saveDraft();
    updateComposer();
  }
  const quote = note.originalQuote;
  const quoteText = typeof quote === 'string' ? quote
    : typeof quote?.text === 'string' ? quote.text
    : typeof quote?.excerpt === 'string' ? quote.excerpt
    : typeof quote?.quote === 'string' ? quote.quote : null;
  const sourceId = note.source?.id ?? quote?.messageId;
  const sourceThread = note.source?.thread ?? quote?.thread;
  if (!Number.isSafeInteger(sourceId)) {
    if (continueNote) storeStatus('纸条内容已放入输入框，检查后发送。');
    else storeStatus('这张纸条没有可定位的聊天原话。');
    return;
  }
  const message = room.messages.find(m => m.id === sourceId);
  const messageThread = message?.meta?.thread || room.thread || 'window';
  if (!message || (note.source && (note.source.scope !== chatScope || message.from !== note.source.from || message.ts !== note.source.ts)) ||
      (sourceThread && sourceThread !== messageThread)) {
    storeStatus(continueNote ? '纸条内容已放入输入框，原聊天消息目前无法定位。' : '这条原话不在当前对话中。留存的摘录在客厅「回头聊」。');
    return;
  }
  const expectedText = quoteText ?? note.text;
  const attachments = message.meta?.attachments || [];
  if ((quoteText ? !message.text.includes(expectedText) : message.text !== expectedText) || (note.source && (attachments.length !== note.attachmentNames.length ||
      attachments.some((a, index) => a.name !== note.attachmentNames[index])))) {
    storeStatus(continueNote ? '纸条内容已放入输入框，原聊天消息内容已变化。' : '原消息的内容已经变了。收藏时的摘录在客厅「回头聊」。');
    return;
  }
  storeStatus(continueNote ? '纸条内容已放入输入框，检查后发送。' : '');
  focusSource(log.querySelector('[data-id="' + message.id + '"]'), false);
}
function build(m) {
  const me = m.from === 'human';
  const row = element('article', 'msg ' + (me ? 'me' : 'ai'));
  if (m.id != null) row.dataset.id = m.id;
  row.dataset.from = m.from;
  row.dataset.ts = m.ts;
  row.setAttribute('aria-label', me ? 'Iris 的消息' : 'Adrian 的消息');
  const byline = element('div', 'msg-byline');
  byline.append(avatarButton(me ? 'iris' : 'adrian'));
  const tools = m.meta.memoryTools ?? (m.meta.memoryTool ? [m.meta.memoryTool] : []);
  const opening = m.meta.openingMemory;
  const refs = (m.meta.sourceRefs || []).filter(ref => typeof ref.excerpt === 'string' && ref.excerpt.trim());
  row.append(byline);
  const content = element('div', 'msg-content');
  if (m.id != null && ((!me && (tools.length || opening || refs.length)) || (me && m.meta.retryRequestId && tools.length))) {
    content.append(buildTracePill(tools, refs, m.meta.archiveMode, opening));
  }
  const attachments = m.meta.attachments || [];
  const imageOnly = attachments.length === 1 && attachments[0].kind === 'image' && !m.text && !m.meta.quote;
  const body = element('div', imageOnly ? 'image-message' : 'bubble');
  if (m.meta.quote) body.append(element('blockquote', '', m.meta.quote.who + ' · ' + m.meta.quote.text));
  for (const a of attachments) {
    if (a.kind === 'text') {
      const file = element('details');
      file.append(element('summary', '', a.name), element('pre', 'words', a.text));
      body.append(file);
    }
    if (a.kind === 'image') body.append(imageCard(a));
    if (a.kind === 'audio') {
      body.classList.add('media-bubble');
      body.append(voiceCard(a), element('small', 'sample-caption', a.name));
    }
  }
  const chunks = me ? m.meta.parts : m.meta.chatBubbles && !m.text.includes('\x60\x60\x60') ? m.text.split(/\n\s*\n/u).filter(Boolean) : null;
  if (chunks?.length > 1) {
    for (const chunk of chunks.slice(0, -1)) {
      const bubble = element('div', 'bubble chat-fragment');
      bubble.append(element('span', 'words', chunk));
      content.append(bubble);
      if (m.id != null) addGestureMenu(bubble, m);
    }
    body.append(element('span', 'words', chunks.at(-1)));
  } else if (m.text) body.append(element('span', 'words', m.text));
  const dated = new Date(m.ts);
  const showDay = dated.toDateString() !== new Date().toDateString();
  const timeLabel = (showDay ? dated.toLocaleDateString('zh-CN') + ' ' : '') + hm(m.ts);
  const stamp = element('time', imageOnly ? 'image-time' : '', timeLabel);
  stamp.dateTime = m.ts;
  body.append(stamp);
  content.append(body);
  if (m.id == null) {
    row.append(content);
    return row;
  }
  const actions = element('div', 'message-actions');
  if (me && liveLab && m.meta.replyInProgress) {
    const stop = control('停止回复', async () => {
      stop.disabled = true;
      try {
        const {cancelled} = await chatService.cancel(m.meta.thread, m.meta.retryRequestId);
        if (!cancelled) toast('正在核对最新回复。');
      } catch { toast('停止请求未确认，请再试一次。'); }
      finally { stop.disabled = false; }
    });
    stop.textContent = '停止回复';
    stop.className = 'pending-action';
    actions.append(stop);
  } else if (me && liveLab && m.meta.retryRequestId) {
    const retry = control('重试这条未完成的消息', () => retryPending(m));
    retry.textContent = '重试回复';
    retry.className = 'pending-action pending-retry';
    actions.append(retry);
  }
  if (!me) {
    actions.append(control('复制消息', () => copy(m), 'copy'));
    if (!m.meta.wake) actions.append(control('重新生成回复', () => retryMessage(m), 'retry'));
    if (m.text) {
      const read = control('朗读消息', event => readAloud(m.text, event.currentTarget), 'read');
      read.setAttribute('aria-pressed', 'false');
      actions.append(read);
    }
  }
  const more = control('更多消息操作', event => menu(m, event.currentTarget), 'more');
  more.setAttribute('aria-haspopup', 'dialog');
  more.setAttribute('aria-controls', 'choices');
  more.setAttribute('aria-expanded', 'false');
  actions.append(more);
  if (!me) actions.append(usageButton(m));
  content.append(actions);
  addGestureMenu(body, m);
  row.append(content);
  return row;
}
function updateComposer() {
  const atBottom = log.scrollHeight - log.clientHeight - log.scrollTop < 4;
  const keepForPanel = (panel?.dialog?.id === 'composer-kit' || panel?.dialog?.id === 'model-menu') &&
    composer.classList.contains('is-writing');
  const writing = document.activeElement === say || document.activeElement === picker ||
    document.activeElement === $('model-pill') || keepForPanel || !!(say.value || media || quote);
  composer.classList.toggle('is-writing', writing);
  say.style.height = 'auto';
  say.style.height = Math.min(say.scrollHeight + 2, 108) + 'px';
  const ready = !!(say.value.trim() || media);
  $('send').querySelector('use').setAttribute('href', ready ? '#i-send' : '#i-mic');
  $('send').setAttribute('aria-label', ready ? '发送消息' : '使用声音样例');
  attachmentChip.hidden = !media;
  attachmentChip.textContent = media ? '×　' + (typeof media === 'object' ? media : room.media[media]).name : '';
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function draftKey() { return 'haven.room.draft.' + chatScope + '.' + room.thread; }
function saveDraft() {
  if (!room) return;
  const key = draftKey();
  if (say.value || media || quote) {
    const draft = { text: say.value, media, quote };
    drafts.set(key, draft);
    try { sessionStorage.setItem(key, JSON.stringify(draft)); } catch {}
  } else {
    drafts.delete(key);
    try { sessionStorage.removeItem(key); } catch {}
  }
}
function restoreDraft() {
  const key = draftKey();
  let draft = drafts.get(key);
  if (!draft) {
    try { draft = JSON.parse(sessionStorage.getItem(key)); } catch {}
  }
  say.value = draft?.text || '';
  media = (validLocalFile(draft?.media) || Object.hasOwn(room.media, draft?.media)) ? draft.media : '';
  setQuote(draft?.quote || null, false);
}

async function showMemoryLab() {
  const { memoryLabExample } = await import('./memory-lab-example.mjs');
  const panel = element('details', 'memory-lab-guide');
  panel.append(element('summary', '', '隔离记忆试验'));
  panel.append(element('p', '', '选一句放入输入框，再点发送。回复由模拟模型生成，记忆工具使用合成测试库。'));
  const actions = element('div', 'lab-examples');
  for (const [key, label] of [['hold', '记下'], ['search', '找回'], ['dream', '做梦']]) {
    actions.append(control(label, () => {
      if (!room || busy) return;
      if (say.value.trim() && !Object.values(memoryLabExample).includes(say.value.trim())) {
        toast('输入框里还有草稿，清空后可以选择示例。');
        return;
      }
      say.value = memoryLabExample[key];
      panel.open = false;
      updateComposer();
      say.focus();
    }));
  }
  panel.append(actions);
  document.querySelector('.chat-date').replaceWith(panel);
  say.placeholder = '从上方选择一句试验消息…';
}
function attach(kind) {
  media = kind;
  updateComposer();
}

function displayConfirmed(additions) {
  log.querySelector('.chat-empty')?.remove();
  for (const message of additions) {
    const index = room.messages.findIndex(previous => previous.id >= message.id);
    if (index < 0) {
      room.messages.push(message);
      const confirmed = build(message);
      const waiting = log.querySelector('.outgoing');
      if (waiting) waiting.before(confirmed); else log.append(confirmed);
      continue;
    }
    const previous = room.messages[index];
    const row = log.querySelector('[data-id="' + previous.id + '"]');
    if (previous.id !== message.id) {
      room.messages.splice(index, 0, message);
      row.before(build(message));
    } else if (previous.meta.retryRequestId) {
      room.messages[index] = message;
      row.replaceWith(build(message));
    }
  }
}

function clearDraft() {
  say.value = '';
  setQuote(null);
  attach('');
  saveDraft();
}

// Render live tool steps and smooth provider deltas on animation frames.
// Only the final, stored reply gets actions and a collapsed receipt pill.
async function withReplyStream(anchor, request, bubbles = false) {
  const followOnInsert = log.scrollHeight - log.clientHeight - log.scrollTop < 96;
  const row = build({ from: 'ai', text: 'Adrian 正在回复…', ts: new Date().toISOString(), meta: {} });
  row.classList.add('stream-reply', 'waiting');
  row.querySelector('time').remove();
  const traceLive = element('div', 'trace-live');
  traceLive.hidden = true;
  traceLive.setAttribute('aria-live', 'polite');
  row.querySelector('.msg-content').prepend(traceLive);
  anchor.after(row);
  if (followOnInsert) log.scrollTop = log.scrollHeight;
  const words = row.querySelector('.words');
  const output = document.createTextNode('');
  const liveSteps = new Map();
  let remainder = '';
  let frame = 0;
  let pending = '';
  let draining = false;
  let drainResolve = null;
  let drainTimer = 0;

  function renderStep(event) {
    const follow = log.scrollHeight - log.clientHeight - log.scrollTop < 96;
    if (event.type === 'status') {
      if (row.classList.contains('waiting')) {
        words.textContent = event.phase === 'writing' && liveSteps.size ? '阿川正在组织回复…' : '阿川在想怎么回复…';
      }
      if (follow) log.scrollTop = log.scrollHeight;
      return;
    }
    if (event.type !== 'tool') return;
    const info = liveToolStep(event);
    const key = event.id || (event.name + ':' + liveSteps.size);
    let item = liveSteps.get(key);
    if (!item) {
      item = element('div', 'trace-live-row');
      liveSteps.set(key, item);
      traceLive.append(item);
      traceLive.hidden = false;
    }
    item.classList.toggle('is-done', info.done);
    item.classList.toggle('is-failed', info.failed);
    const mark = info.done
      ? element('span', info.failed ? 'trace-warn' : 'trace-check', info.failed ? '!' : '✓')
      : element('span', 'trace-dot-live');
    mark.setAttribute('aria-hidden', 'true');
    const nodes = [mark, element('span', 'trace-live-text', info.label)];
    if (info.badge) nodes.push(element('span', 'trace-badge', info.badge));
    item.replaceChildren(...nodes);
    if (follow) log.scrollTop = log.scrollHeight;
  }

  function paint() {
    frame = 0;
    if (!pending) {
      if (drainResolve) { const done = drainResolve; drainResolve = null; done(); }
      return;
    }
    const follow = log.scrollHeight - log.clientHeight - log.scrollTop < 96;
    if (row.classList.contains('waiting')) {
      row.classList.remove('waiting');
      words.replaceChildren(output);
    }
    const chars = Array.from(pending);
    const step = chars.length <= 18 ? chars.length : draining ? Math.max(8, Math.ceil(chars.length / 5)) : Math.max(4, Math.ceil(chars.length / 9));
    const slice = chars.slice(0, step).join('');
    pending = chars.slice(step).join('');
    if (bubbles) {
      remainder += slice;
      const chunks = remainder.includes('\x60\x60\x60') ? [remainder] : remainder.split(/\n[ \t]*\n+/u);
      remainder = chunks.pop();
      for (const chunk of chunks) {
        if (!chunk.trim()) continue;
        const bubble = element('div', 'bubble chat-fragment');
        bubble.append(element('span', 'words', chunk));
        words.parentElement.before(bubble);
      }
      output.data = remainder;
    } else output.appendData(slice);
    if (follow) log.scrollTop = log.scrollHeight;
    if (pending) frame = requestAnimationFrame(paint);
    else if (drainResolve) { const done = drainResolve; drainResolve = null; done(); }
  }

  const controller = new AbortController();
  const streamState = { controller, thread: room?.thread ?? null, requestId: null };
  activeStream = streamState;
  $('stop-bar').hidden = false;

  try {
    const result = await request({
      signal: controller.signal,
      onStart(meta) {
        if (activeStream === streamState && meta) Object.assign(streamState, meta);
      },
      onText(text) {
        if (controller.signal.aborted) return;
        pending += text;
        if (!frame) frame = requestAnimationFrame(paint);
      },
      onEvent(event) {
        if (controller.signal.aborted) return;
        renderStep(event);
      }
    });
    if (controller.signal.aborted) {
      const error = new Error('已停止回复');
      error.name = 'AbortError';
      throw error;
    }
    if (pending) {
      draining = true;
      if (!frame) frame = requestAnimationFrame(paint);
      await new Promise(resolve => {
        drainResolve = resolve;
        drainTimer = setTimeout(resolve, 360);
      });
    }
    return result;
  } finally {
    if (activeStream === streamState) {
      activeStream = null;
      $('stop-bar').hidden = true;
    }
    cancelAnimationFrame(frame);
    clearTimeout(drainTimer);
    row.remove();
  }
}

function retryPending(message) {
  if (outgoing[0]?.id === message.meta.retryRequestId) return resumeBatch();
  return writeChat(async () => {
    const anchor = log.querySelector('[data-id="' + message.id + '"]');
    const additions = await withReplyStream(anchor, stream => chatService.retryPending(message, stream), Boolean(message.meta?.chatBubbles));
    displayConfirmed(additions);
    confirmationWatch++;
    paused = Boolean(outgoing[0]?.sealed);
    if (message.text === say.value.trim() && JSON.stringify(mediaOf(message.meta.attachments[0])) === JSON.stringify(media) &&
        (message.meta.quote?.id ?? null) === (quote?.id ?? null)) clearDraft();
  }, '还没有收到这条消息的回复。', () => retryPending(message), { allowTyping: true });
}

// A short pause gathers successive text messages into one model turn.
function persistOutgoing() {
  const key = chatScope + '/' + room.thread;
  const snapshot = structuredClone(outgoing);
  writes = writes.catch(() => {}).then(() => outbox(key, snapshot));
  return writes;
}
function scheduleBatch() {
  clearTimeout(timer);
  if (!room || busy || paused || sendingBatch || !outgoing.length) return;
  timer = setTimeout(flushBatch, Math.max(0, due - Date.now()));
}
function queueRow(item) {
  const attachment = typeof item.media === 'object' ? item.media : room.media[item.media];
  const row = build({ from: 'human', text: item.lines.join('\n\n'), ts: item.ts, meta: {
    parts: item.lines, attachments: attachment ? [attachment] : [], quote: item.quote } });
  row.classList.add('outgoing');
  row.dataset.batch = item.id;
  row.querySelector('time').textContent = item.sealed ? '等待确认' : '待发送';
  const takeBack = control('取回待发消息', () => {
    if (sendingBatch || (!paused && item.sealed)) return;
    if (say.value || media || quote) { toast('先保存或发出输入框里的草稿。'); return; }
    clearTimeout(timer);
    outgoing = outgoing.filter(other => other.id !== item.id);
    row.remove();
    say.value = item.lines.join('\n\n');
    media = item.media;
    setQuote(item.quote);
    saveDraft();
    paused = Boolean(outgoing[0]?.sealed);
    persistOutgoing().catch(() => storeStatus('待发列表暂时无法保存。'));
    if (paused) storeStatus('下一轮待确认。', resumeBatch); else { storeStatus(''); scheduleBatch(); }
  });
  takeBack.className = 'take-back';
  row.querySelector('.msg-content').append(takeBack);
  return row;
}
let confirmationWatch = 0;
function watchConfirmation(requestId, since = 0, humanId) {
  if (!liveLab || !requestId) return;
  const ticket = ++confirmationWatch;
  const target = room;
  const current = () => ticket === confirmationWatch && room === target;
  async function check(attempt) {
    if (!current()) return;
    if (!busy) {
      try {
        const messages = await chatService.confirmedTurn(target.thread, requestId, since, humanId);
        if (!current()) return;
        if (!busy && messages?.length === 1) {
          const previous = room.messages.find(m=>m.id===messages[0].id);
          const pending = messages[0];
          if (!previous) log.querySelector('[data-batch="' + requestId + '"]')?.remove();
          if (!previous || previous.meta.replyInProgress !== pending.meta.replyInProgress ||
              previous.meta.stoppedByUser !== pending.meta.stoppedByUser ||
              (pending.meta.memoryTools?.length ?? 0) > (previous.meta.memoryTools?.length ?? 0))
            displayConfirmed(messages);
          if (pending.meta.replyInProgress) {
            storeStatus('阿川正在回复…', null, { dismiss:false });
            setTimeout(() => check(0), 2000);
            return;
          }
          if (pending.meta.stoppedByUser) {
            outgoing = outgoing.filter(item => item.id !== requestId);
            await persistOutgoing();
            if (!current()) return;
            paused = Boolean(outgoing[0]?.sealed);
            storeStatus('');
            scheduleBatch();
            return;
          }
          if (pending.meta.replyInProgress === false) {
            storeStatus('这条消息还没有完整回复。', () => retryPending(pending));
            return;
          }
        }
        if (!busy && messages?.length === 2) {
          const item = outgoing.find(item => item.id === requestId);
          if (item) {
            log.querySelector('[data-batch="' + item.id + '"]')?.remove();
            outgoing = outgoing.filter(other => other !== item);
          }
          displayConfirmed(messages);
          paused = Boolean(outgoing[0]?.sealed);
          if (item) await persistOutgoing();
          if (!current()) return;
          storeStatus(paused ? '下一轮待确认。' : '', paused ? resumeBatch : undefined);
          scheduleBatch();
          return;
        }
      } catch { /* The original retry action remains available. */ }
    }
    if (current() && attempt < 30) setTimeout(() => check(attempt+1), 4000);
  }
  setTimeout(() => check(0), 1000);
}
function recoverOutboxItem(item) {
  if (!item) return;
  if (say.value || media || quote) { toast('先保存或发出输入框里的草稿。'); return; }
  clearTimeout(timer);
  outgoing = outgoing.filter(other => other.id !== item.id);
  log.querySelector('[data-batch="' + item.id + '"]')?.remove();
  say.value = item.lines.join('\n\n');
  media = item.media;
  setQuote(item.quote);
  saveDraft();
  paused = Boolean(outgoing[0]?.sealed);
  if (room) issues.delete(room.thread);
  persistOutgoing().catch(() => storeStatus('待发列表暂时无法保存。'));
  if (paused) storeStatus('下一轮待确认。', resumeBatch); else { storeStatus(''); scheduleBatch(); }
}
function resumeBatch() {
  confirmationWatch++;
  paused = false;
  if (room) issues.delete(room.thread);
  storeStatus('');
  due = 0;
  scheduleBatch();
}
function send() {
  if (!room || (busy && !sendingBatch)) return;
  const text = say.value.trim();
  if (!text && !media) {
    showChoices('声音样例', [['附上本地样音', () => attach('audio')]], $('send'));
    return;
  }
  issues.delete(room.thread);
  let item = outgoing.at(-1);
  const merge = item && !item.sealed && !media && !quote && !item.media && !item.quote &&
    item.model === room.model && item.route === room.route && item.lines.length < 32 &&
    item.lines.join('\n\n').length + text.length + 2 <= 32000 && !memoryLab && !providerLab;
  if (merge) item.lines.push(text);
  else {
    const environment = liveLab && !room.anniversaryTrial && room.route && room.route !== 'mock'
      ? captureDeviceContext() : undefined;
    if (environment?.locationPending && !locationNoticeShown) {
      locationNoticeShown = true;
      storeStatus('本条不等待定位；如果设备允许，后续消息会附带附近城市和天气。');
    }
    item = { id: randomUUIDv4(), lines: [text], ts: new Date().toISOString(), media, quote, model: room.model, route: room.route,
      ...(environment && { environment }) };
    outgoing.push(item);
  }
  const old = log.querySelector('[data-batch="' + item.id + '"]');
  log.querySelector('.chat-empty')?.remove();
  if (old) old.replaceWith(queueRow(item)); else log.append(queueRow(item));
  clearDraft();
  persistOutgoing().catch(() => { paused = true; storeStatus('待发消息还在本页，暂时无法保存。', resumeBatch); });
  log.scrollTop = log.scrollHeight;
  due = Date.now() + 1800;
  scheduleBatch();
}
async function flushBatch() {
  if (busy || paused || sendingBatch || !outgoing.length) return;
  const item = outgoing[0];
  if (item.model !== room.model || item.route !== room.route) {
    paused = true;
    storeStatus('待发消息属于原来的线路或模型，可取回草稿后重新发送。', () => recoverOutboxItem(item), { retryLabel: '取回草稿' });
    return;
  }
  sendingBatch = true;
  log.classList.add('sending-batch');
  item.sealed = true;
  setBusy(true, false);
  let row = log.querySelector('[data-batch="' + item.id + '"]');
  if (!row) row = log.querySelector('[data-id="' + room.messages.find(m => m.meta.clientRequestId === item.id)?.id + '"]');
  try {
    await persistOutgoing();
    const text = item.lines.join('\n\n');
    const batch = { ...item, parts: item.lines.length > 1 ? item.lines : undefined };
    const messages = await withReplyStream(row, stream => chatService.send(text, item.media, item.quote, stream, batch), true);
    const follow = log.scrollHeight - log.clientHeight - log.scrollTop < 72;
    if (row.classList.contains('outgoing')) row.remove();
    displayConfirmed(messages);
    outgoing.shift();
    if (follow) log.scrollTop = log.scrollHeight;
    await persistOutgoing();
    issues.delete(room.thread);
    storeStatus('');
    void refreshAlarmWidget();
  } catch (error) {
    if (error?.name === 'AbortError') {
      confirmationWatch++;
      outgoing = outgoing.filter(other => other.id !== item.id);
      await persistOutgoing().catch(() => {});
      let saved = null;
      if (liveLab && chatService.confirmedTurn) {
        saved = await chatService.confirmedTurn(room.thread, item.id, Math.max(0, (room.messages.at(-1)?.id ?? 1) - 1)).catch(() => null);
      }
      if (saved?.length) {
        if (row?.classList.contains('outgoing')) row.remove();
        displayConfirmed(saved);
      } else {
        if (row?.classList.contains('outgoing')) row.remove();
        if (!say.value && !media && !quote) {
          say.value = item.lines.join('\n\n');
          media = item.media;
          setQuote(item.quote);
          saveDraft();
        }
      }
      paused = Boolean(outgoing[0]?.sealed);
      issues.delete(room.thread);
      storeStatus('');
      toast('已停止回复');
    } else if (error.status === 409 && /线路已经改变/.test(error.notice || '')) {
      paused = true;
      storeStatus(error.notice, () => recoverOutboxItem(item), { retryLabel: '取回草稿' });
    } else {
      paused = true;
      storeStatus(error.notice || '这一轮还没确认，待发消息已保留。', resumeBatch);
      watchConfirmation(item.id, Math.max(0,(room.messages.at(-1)?.id ?? 1)-1));
    }
  } finally {
    sendingBatch = false;
    log.classList.remove('sending-batch');
    setBusy(false);
  }
}

quoteChip.onclick = () => setQuote(null);
attachmentChip.onclick = () => attach('');
$('stop-reply').onclick = stopActiveReply;
const fileInput = $('local-file');
fileInput.accept = acceptedFiles;
fileInput.onchange = async () => {
  const file = fileInput.files[0], thread = room?.thread;
  fileInput.value = '';
  if (!file) return;
  try {
    const item = await readLocalFile(file);
    if ((!busy || sendingBatch) && room?.thread === thread) attach(item);
  } catch (error) { toast(error instanceof TypeError ? '请使用 UTF-8 编码的文本文件。' : error.message); }
};
let cameraStream = null;
let cameraRequestGeneration = 0;
function stopCamera({ invalidate = false } = {}) {
  if (invalidate) cameraRequestGeneration++;
  const stream = cameraStream;
  cameraStream = null;
  stream?.getTracks().forEach(track => track.stop());
  cameraPreview.srcObject = null;
  cameraShutter.disabled = true;
  cameraNative.hidden = true;
}
function fallbackToNativeCamera() {
  stopCamera({ invalidate: true });
  if (cameraDialog.open) cameraDialog.close();
  fileInput.accept = 'image/jpeg,image/png,image/webp';
  fileInput.setAttribute('capture', 'environment');
  fileInput.click();
}
async function openCameraCapture() {
  const requestGeneration = ++cameraRequestGeneration;
  cameraStatus.textContent = '正在请求相机权限…';
  cameraShutter.disabled = true;
  cameraNative.hidden = true;
  cameraDialog.showModal();
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraStatus.textContent = '此浏览器不支持网页相机。请选择“改用系统拍照”。';
    cameraNative.hidden = false;
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } }, audio: false
    });
    if (requestGeneration !== cameraRequestGeneration || !cameraDialog.open) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraStream = stream;
    cameraPreview.srcObject = stream;
    await cameraPreview.play();
    if (requestGeneration !== cameraRequestGeneration || !cameraDialog.open) {
      stream.getTracks().forEach(track => track.stop());
      if (cameraStream === stream) stopCamera();
      return;
    }
    cameraStatus.textContent = '确认画面后按“拍照”。';
    cameraShutter.disabled = false;
  } catch (error) {
    if (requestGeneration !== cameraRequestGeneration) return;
    stopCamera();
    cameraStatus.textContent = error?.name === 'NotAllowedError'
      ? '相机权限未开启。可以允许权限后重试，或改用系统拍照。'
      : '相机暂不可用。可以改用系统拍照。';
    cameraNative.hidden = false;
    if (!cameraDialog.open) cameraDialog.showModal();
  }
}
async function captureCameraFrame() {
  if (!cameraStream || cameraPreview.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const width = cameraPreview.videoWidth, height = cameraPreview.videoHeight;
  if (!width || !height) return;
  cameraFrame.width = width;
  cameraFrame.height = height;
  cameraFrame.getContext('2d').drawImage(cameraPreview, 0, 0, width, height);
  const blob = await new Promise(resolve => cameraFrame.toBlob(resolve, 'image/jpeg', .9));
  if (!blob) { toast('没有读到相机画面，请重试。'); return; }
  const file = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' });
  const thread = room?.thread;
  stopCamera();
  cameraDialog.close();
  try {
    const item = await readLocalFile(file);
    if ((!busy || sendingBatch) && room?.thread === thread) attach(item);
  } catch (error) { toast(error.message); }
}
cameraShutter.onclick = captureCameraFrame;
$("camera-cancel").onclick = () => { stopCamera({ invalidate: true }); cameraDialog.close(); };
cameraNative.onclick = fallbackToNativeCamera;
cameraDialog.addEventListener('cancel', event => { event.preventDefault(); stopCamera({ invalidate: true }); cameraDialog.close(); });
cameraDialog.addEventListener('close', () => stopCamera());
window.addEventListener('pagehide', () => stopCamera({ invalidate: true }));
function budgetBadgeLabel(limit) {
  if (!limit) return '不限';
  return limit >= 1024 && limit % 1024 === 0 ? (limit / 1024) + 'k' : String(limit);
}
function openContextDialog() {
  dismissPanel();
  const dialog = $('context-dialog');
  if (!dialog.open) dialog.showModal();
  window.dispatchEvent(new CustomEvent('haven-context-opened'));
  refreshLineDefault();
  refreshBudgetPreview();
}
function openKit() {
  const query = '?thread=' + encodeURIComponent(room?.thread || 'window');
  $('kit-tools').href = '/other/' + query + '#tools';
  $('kit-tools').hidden = !liveLab;
  $('kit-samples').hidden = liveLab;
  if (room) $('kit-context-badge').textContent = '预算 ' + budgetBadgeLabel(room.contextBudget);
  instructionsUI.refreshBadge();
  openPanel($('composer-kit'), $('attach'));
}
$('attach').onclick = () => openKit();
$('kit-context').onclick = () => openContextDialog();
$('budget-shortcut').onclick = () => openContextDialog();
$('close-context').onclick = () => $('context-dialog').close();
$('context-dialog').addEventListener('click', event => {
  const dialog = $('context-dialog');
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) {
    dialog.close();
  }
});
for (const kind of ['camera', 'photo', 'file']) {
  $('kit-' + kind).onclick = () => {
    dismissPanel();
    if (kind === 'camera') {
      openCameraCapture();
      return;
    }
    fileInput.accept = kind === 'file' ? acceptedFiles : 'image/jpeg,image/png,image/webp';
    fileInput.removeAttribute('capture');
    fileInput.click();
  };
}
for (const [id, kind] of [['kit-rabbit', 'image'], ['kit-audio', 'audio']]) {
  $(id).onclick = () => { dismissPanel(); attach(kind); };
}
$('kit-samples').ontoggle = positionPanel;
composer.onsubmit = ev => { ev.preventDefault(); send(); };
for (const button of [$('send'), $('attach'), $('model-pill')]) {
  button.addEventListener('pointerdown', event => {
    if (document.activeElement === say) event.preventDefault();
  });
}
say.oninput = () => {
  updateComposer();
  if (outgoing.length && !outgoing.at(-1).sealed) {
    due = Date.now() + 1800;
    scheduleBatch();
  }
};
say.addEventListener('focus', updateComposer);
composer.addEventListener('focusout', event => {
  if (!composer.contains(event.relatedTarget)) requestAnimationFrame(updateComposer);
});
window.addEventListener('pagehide', saveDraft);
if (touchInput) say.setAttribute('enterkeyhint', 'enter');
say.onkeydown = ev => {
  if (ev.key === 'Enter' && !ev.shiftKey && !touchInput && !ev.isComposing && ev.keyCode !== 229) {
    ev.preventDefault();
    if (say.value.trim() || media) send();
  }
};
function liveEmptyMessage() {
  if (room.anniversaryTrial) return '这个窗口可以核对你们的纪念日。';
  return room.memoryScope === 'personal' ? '跟阿川说句话吧。' : '写下一个虚构的小故事，下一轮可以接着聊。';
}
function showLiveMemoryScope() {
  const label = room.anniversaryTrial ? '纪念日试聊' : room.memoryScope === 'personal' ? 'Ombre 真实库' :
    room.memoryScope === 'synthetic' ? 'Ombre 隔离库' : '本机试聊';
  const list = element('a', 'tools-link', '工具清单');
  list.href = '/other/?thread=' + encodeURIComponent(room.thread) + '#tools';
  document.querySelector('.chat-date').replaceChildren((room.routeLabel || room.model) + ' · ' + label, list);
  log.setAttribute('aria-label', '与 Adrian 的对话 · ' + label);
  say.placeholder = room.anniversaryTrial ? '问问阿川我们的纪念日…' :
    room.memoryScope === 'synthetic' ? '写一句合成测试消息…' : '写给 Adrian…';
  const empty = log.querySelector('.chat-empty');
  if (empty) empty.textContent = liveEmptyMessage();
}
// Collapsible Moon Alarm widget in chat header (live room only)
const alarmBtn = $('alarm-widget');
let alarmState = null;
let alarmRequestVer = 0;

function shortAlarmClock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}
function friendlyAlarmTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toDateString() === date.toDateString();
  const clock = shortAlarmClock(iso);
  if (sameDay) return '今天 ' + clock;
  if (tomorrow) return '明天 ' + clock;
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}
function paintAlarmWidget(state) {
  alarmState = state;
  const hasAlarm = Boolean(liveLab && room && !room.anniversaryTrial && state?.nextWakeAt);
  try {
    if (room?.thread) {
      sessionStorage.setItem('haven.alarm.cache.' + room.thread, JSON.stringify({
        hasAlarm, nextWakeAt: state?.nextWakeAt ?? null, nextWakeNote: state?.nextWakeNote ?? null
      }));
    }
  } catch {}
  alarmBtn.hidden = !hasAlarm;
  if (!hasAlarm) {
    if (panel?.dialog?.id === 'alarm-popover') dismissPanel();
    return;
  }
  const timeText = shortAlarmClock(state.nextWakeAt);
  alarmBtn.classList.add('has-alarm');
  $('alarm-charm-time').hidden = !timeText;
  $('alarm-charm-time').textContent = timeText;
  alarmBtn.title = `阿川的小闹钟 · ${friendlyAlarmTime(state.nextWakeAt)}`;
  alarmBtn.setAttribute('aria-label', alarmBtn.title);

  const sourceLabel = state?.nextWakeSource === 'self' ? '阿川自己约的' : state?.nextWakeSource === 'user' ? '手动约好' : '默认定时';
  $('alarm-pop-open').href = '/living/adrian/wake/?thread=' + encodeURIComponent(room.thread);
  $('alarm-pop-status').textContent = state?.running ? '阿川正醒着，在想做什么…'
    : state?.oneShotArmed ? '阿川自己约的（这次会按时醒来）'
    : `${sourceLabel}${state?.scheduleAllowed === false ? '（测试屋仅展示）' : ''}`;
  $('alarm-pop-badge').hidden = !timeText;
  $('alarm-pop-badge').textContent = friendlyAlarmTime(state.nextWakeAt);
  $('alarm-pop-detail').hidden = false;
  $('alarm-pop-time').textContent = '下次醒来 · ' + friendlyAlarmTime(state.nextWakeAt);
  const note = (state.nextWakeNote || '').trim();
  $('alarm-pop-note').hidden = !note;
  $('alarm-pop-note').textContent = note ? '阿川留给自己的备忘：' + note : '';
  $('alarm-pop-cancel').hidden = false;
}
function triggerMoonDrop(mode = 'is-dropping') {
  const wrap = $('alarm-string-wrap');
  if (!wrap) return;
  wrap.classList.remove('is-dropping', 'is-tugging');
  void wrap.offsetWidth;
  wrap.classList.add(mode);
}
async function refreshAlarmWidget() {
  if (!liveLab || !room || room.anniversaryTrial) {
    alarmBtn.hidden = true;
    return;
  }
  const target = room.thread;
  const ver = ++alarmRequestVer;
  try {
    const next = await gatewayRequest('wake?thread=' + encodeURIComponent(target));
    if (ver === alarmRequestVer && room?.thread === target) paintAlarmWidget(next);
  } catch { /* Keep last known moon state. */ }
}
alarmBtn.onclick = () => {
  if (!room || !alarmState?.nextWakeAt) return;
  paintAlarmWidget(alarmState);
  openPanel($('alarm-popover'), alarmBtn);
  if ($('alarm-popover').open) triggerMoonDrop('is-dropping');
  void refreshAlarmWidget();
};
$('alarm-moon-tug').onclick = () => triggerMoonDrop('is-tugging');
$('alarm-pop-cancel').onclick = async () => {
  if (!room) return;
  const btn = $('alarm-pop-cancel');
  btn.disabled = true;
  try {
    const next = await gatewayRequest('wake/settings', { thread: room.thread, nextWakeAt: null });
    paintAlarmWidget(next);
    toast('已取消这次小闹钟');
  } catch (error) {
    toast(error?.notice || '暂时未能取消闹钟');
  } finally {
    btn.disabled = false;
  }
};
if (liveLab) document.addEventListener('visibilitychange', () => {
  if (!document.hidden && room) void refreshAlarmWidget();
});

// A wake can publish while this window stays open on another device.
if (liveLab) {
  let readingDelivery = false;
  async function receiveDelivery() {
    const target = room;
    if (!target || busy || outgoing.length || document.hidden || readingDelivery) return;
    readingDelivery = true;
    try {
      const since = target.messages.at(-1)?.id ?? 0;
      const page = await chatService.recentDelivery(target.thread, since);
      if (room !== target || busy || outgoing.length || page.route !== target.route || !page.messages.length) return;
      const follow = log.scrollHeight - log.clientHeight - log.scrollTop < 72;
      displayConfirmed(page.messages);
      if (follow) log.scrollTop = log.scrollHeight;
    } catch { /* The next visible poll can recover delivery after a disconnect. */ }
    finally { readingDelivery = false; }
  }
  document.addEventListener('visibilitychange', receiveDelivery);
  setInterval(receiveDelivery, 15000);
}
if (liveLab) document.addEventListener('visibilitychange', async () => {
  const target = room;
  if (document.hidden || !target) return;
  const current = await chatService.routes().catch(() => null);
  if (!current || room !== target || current.thread !== target.thread || current.route !== target.route || current.model !== target.model) return;
  target.memoryScope = current.memoryScope;
  target.anniversaryTrial = current.anniversaryTrial;
  showLiveMemoryScope();
});
async function loadRoom({ select, create = false, locateNote = false, locateMessage = false } = {}) {
  if (busy) return;
  saveDraft();
  dismissPanel();
  if ($('window-drawer').open) $('window-drawer').close();
  stopReading();
  playing?.pause();
  playing = null;
  setBusy(true);
  log.setAttribute('aria-busy', 'true');
  storeStatus(chatService.persistent ? '正在读取本机对话…' : '');
  let selected = false;
  try {
    if (create) select = (await chatService.createWindow()).id;
    if (select) {
      await chatService.openWindow(select);
      selected = true;
    }
    room = await chatService.room();
    window.__havenRoomState = { thread: room.thread, route: room.route };
    window.dispatchEvent(new CustomEvent('haven-room-changed', { detail: window.__havenRoomState }));
    document.querySelector('#room-nav a[href^="/other/"]').href = '/other/?thread=' + encodeURIComponent(room.thread);
    document.querySelector('#room-nav a[href^="/living/"]').href = '/living/?thread=' + encodeURIComponent(room.thread);
    restoreDraft();
    if (liveLab && !room.anniversaryTrial && room.route && room.route !== 'mock') prewarmDeviceContext().catch(() => {});
    if (memoryLab) {
      if (!document.querySelector('.memory-lab-guide')) await showMemoryLab();
    } else if (liveLab) {
      showLiveMemoryScope();
    } else if (providerLab) {
      document.querySelector('.chat-date').textContent = 'Gateway · 旧家园合成 API';
      say.placeholder = '写一句合成测试消息…';
    } else {
      $('room-date').dateTime = room.date.toLocaleDateString('sv-SE');
      $('room-date').textContent = room.date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      if (chatService.persistent) say.placeholder = '写一条本机测试消息…';
    }
    log.replaceChildren();
    for (const message of room.messages) log.append(build(message));
    if (!room.messages.length) log.append(element('p', 'chat-empty',
      liveLab ? liveEmptyMessage() :
        memoryLab ? '点上方「隔离记忆试验」，从「记下」开始。' : providerLab
        ? '发一句测试消息，再问「Winterfern 灯塔的标记是什么？」'
        : '写给 Adrian…'));
    await writes.catch(() => {});
    outgoing = await outbox(chatScope + '/' + room.thread);
    outgoing = outgoing.filter(item => {
      const human = room.messages.find(m => m.meta.clientRequestId === item.id);
      if (human) return !room.messages.some(m => m.id === human.id + 1 && m.from === 'ai');
      log.append(queueRow(item));
      return true;
    });
    paused = Boolean(outgoing[0]?.sealed);
    due = Date.now() + 1800;
    displayModels();
    if (liveLab && room.catalogReady === false && room.hasKey) refreshChatModels();
    renderContext(room);
    instructionsUI.refreshBadge();
    void refreshAlarmWidget();
    const storedIssue = issues.get(room.thread);
    if (storedIssue?.route && storedIssue.route !== room.route) issues.delete(room.thread);
    const issue = issues.get(room.thread);
    const last = room.messages.at(-1);
    const pending = last?.meta.retryRequestId && !last.meta.stoppedByUser &&
      (!last.meta.retryRoute || last.meta.retryRoute === room.route) ? last : null;
    const lockedItem = paused ? outgoing[0] : null;
    if (lockedItem && (lockedItem.route !== room.route || lockedItem.model !== room.model)) {
      storeStatus('有条未发出的消息属于原来的线路或模型，可取回草稿后重新发送。', () => recoverOutboxItem(lockedItem), { retryLabel: '取回草稿' });
    } else if (liveLab && (lockedItem || pending)) {
      const retry = lockedItem ? resumeBatch : () => retryPending(pending);
      paused = true;
      if (pending?.meta.replyInProgress && (!lockedItem || lockedItem.id === pending.meta.retryRequestId)) {
        storeStatus('阿川正在回复…', null, { dismiss:false });
      } else storeStatus('正在核对上一轮回复，也可以手动重试。', retry, {
        dismiss: () => { paused = Boolean(outgoing[0]?.sealed); if (!paused) scheduleBatch(); }
      });
      watchConfirmation(lockedItem?.id ?? pending?.meta.retryRequestId,
        Math.max(0,(pending?.id ?? room.messages.at(-1)?.id ?? 1)-1),
        (!lockedItem || lockedItem.id === pending?.meta.retryRequestId) ? pending?.id : undefined);
    }
    else if (paused) storeStatus('上次有一轮待确认，点重试继续。', resumeBatch);
    else storeStatus(issue?.message || '', issue?.retry);
    const linkedMessage = locateMessage && /^\d+$/.test(requestedMessage ?? '')
      ? log.querySelector(`[data-id="${requestedMessage}"]`) : null;
    if (locateNote && requestedNote !== null) await returnToNote();
    else if (linkedMessage) focusSource(linkedMessage, false);
    else if (room.messages.length > 5 || chatService.persistent) requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
    else log.scrollTop = 0;
  } catch (error) {
    if ((!select && !create) || selected || !room) {
      room = null;
      log.replaceChildren();
      say.value = media = '';
      setQuote(null, false);
    }
    const message = create && !select ? '未能确认新窗口，请从窗口列表查看。' : '暂时读不到这个聊天窗口。';
    storeStatus(error.notice || message, select || !create ? () => loadRoom({ select, locateNote, locateMessage }) : null);
  } finally {
    log.setAttribute('aria-busy', 'false');
    setBusy(false);
  }
}
function syncModelLabel() {
  const selected = picker.selectedOptions[0];
  $('model-label').textContent = selected?.textContent || room?.model || '选择模型';
}
function renderModelMenu() {
  const list = $('model-menu-list');
  const refreshBtn = $('model-menu-refresh');
  const canRefresh = Boolean(liveLab && room?.route !== 'mock' && room?.catalogReady !== undefined);
  refreshBtn.hidden = !canRefresh;
  list.replaceChildren();
  for (const model of room?.models ?? []) {
    const active = model === room.model;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'model-option';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(active));
    const name = element('span', 'model-option-name', model);
    item.append(name);
    if (active) item.append(element('span', 'model-option-check', '✓'));
    item.onclick = () => {
      dismissPanel();
      say.focus({ preventScroll: true });
      if (model !== room.model) {
        picker.value = model;
        syncModelLabel();
        changeModel(model);
      }
    };
    list.append(item);
  }
}
function displayModels() {
  picker.replaceChildren(...room.models.map(model => new Option(model, model)));
  if (liveLab && room.route !== 'mock' && room.catalogReady !== undefined) {
    if (!room.models.includes(room.model)) {
      const missing = new Option('请选择回复模型', room.model);
      missing.disabled = true;
      picker.prepend(missing);
    }
  }
  picker.value = room.model;
  syncModelLabel();
  if ($('model-menu').open) renderModelMenu();
}
$('model-pill').onclick = () => {
  if (!room || busy) return;
  renderModelMenu();
  openPanel($('model-menu'), $('model-pill'));
  const selected = $('model-menu-list').querySelector('[aria-selected="true"]');
  selected?.scrollIntoView({ block: 'nearest' });
};
$('model-menu-refresh').onclick = () => {
  dismissPanel();
  refreshChatModels();
};

let catalogLoading;
async function refreshChatModels() {
  const target = room;
  if (!target || catalogLoading === target) return;
  catalogLoading = target;
  try {
    const state = await chatService.refreshModels({ route: target.route });
    if (room !== target) return;
    if (state.route !== room.route) {
      storeStatus('线路已在其他页面切换，请重新读取。', () => loadRoom());
      return;
    }
    const directory = state.routes.find(entry => entry.id === target.route);
    target.models = directory.models;
    target.catalogReady = directory.catalogReady;
    displayModels();
    toast('已读取 ' + directory.models.length + ' 个模型');
  } catch (error) {
    if (room === target) toast(error.notice || '暂时读不到模型目录，请到杂物间核对线路。');
  } finally {
    if (catalogLoading === target) catalogLoading = null;
  }
}

function changeModel(value) {
  return writeChat(async () => {
    const selected = await chatService.selectModel(value);
    room.model = value;
    if (liveLab) { Object.assign(room, selected); showLiveMemoryScope(); }
  }, '模型的选择尚未确认。', () => changeModel(value), { preserveIssue: true });
}
picker.onchange = () => {
  say.focus({ preventScroll: true });
  if (picker.selectedOptions[0]?.dataset.refresh) {
    picker.value = room.model;
    syncModelLabel();
    refreshChatModels();
    return;
  }
  syncModelLabel();
  changeModel(picker.value);
};

const drawer = $('window-drawer');
let listVersion = 0;
async function showWindows() {
  if (busy) return;
  dismissPanel();
  const list = $('window-list');
  const version = ++listVersion;
  list.textContent = '正在读取窗口…';
  if (!drawer.open) drawer.showModal();
  $('open-windows').setAttribute('aria-expanded', 'true');
  try {
    const windows = await chatService.windows();
    if (version !== listVersion || !drawer.open) return;
    list.replaceChildren(...windows.map(({ id, title }) => {
      const button = control(title || '新窗口', () => loadRoom({ select: id }));
      if (id === room?.thread) button.setAttribute('aria-current', 'true');
      return button;
    }));
    if (!windows.length) list.textContent = '还没有已保存的窗口。';
  } catch {
    if (version === listVersion && drawer.open) list.replaceChildren(control('重新读取窗口', showWindows));
  }
}
$('open-windows').onclick = showWindows;
$('close-windows').onclick = () => drawer.close();
drawer.addEventListener('close', () => $('open-windows').setAttribute('aria-expanded', 'false'));
drawer.addEventListener('click', event => {
  if (event.target !== drawer) return;
  const bounds = drawer.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) drawer.close();
});
$('new-window').onclick = () => loadRoom({ create: true });

const budget = $('context-budget');
const cache = $('cache-mode');
const defaultKey = $('default-window-key');
for (const limit of [1024, 4096, 8192, 16384, 32768]) budget.add(new Option(limit.toLocaleString('zh-CN'), limit));
budget.add(new Option('不限制', 0));
cache.add(new Option('跟随线路', 'auto'));
cache.add(new Option('发送窗口键', 'window'));
cache.add(new Option('不发送窗口键', 'provider'));
let budgetRevision = 0;
async function refreshBudgetPreview() {
  const revision = ++budgetRevision;
  if (!$('context-dialog').open) return;
  const active = room;
  const label = $('budget-rounds');
  const numbers = $('budget-numbers');
  numbers.hidden = true;
  if (!chatService.contextPreview || !active) {
    label.textContent = '连接小屋 Gateway 后可查看本窗预算。';
    return;
  }
  label.textContent = '正在估算本窗对话…';
  try {
    const p = await chatService.contextPreview();
    if (revision !== budgetRevision || room !== active) return;
    const total = p.baseTokens + p.historyTokens;
    const fmt = n => n.toLocaleString('zh-CN');
    label.textContent = !p.fits ? '指令与摘要已超出预算，请调高一档' :
      p.rounds ? '预计可带上最近 ' + fmt(p.rounds) + ' 轮对话' : '预计带入 0 轮旧对话';
    $('budget-total').textContent = '约 ' + fmt(total) + (p.budget ? ' / ' + fmt(p.budget) + ' tokens' : ' tokens · 本窗不设上限');
    const shortTotal = total >= 1000 ? (total / 1000).toFixed(1) + 'k' : String(total);
    $('kit-context-badge').textContent = p.budget ? `${shortTotal} / ${budgetBadgeLabel(p.budget)}` : `${shortTotal} · 不限`;
    const track = numbers.querySelector('.budget-track');
    const scale = p.budget || total || 1;
    track.children[0].style.width = Math.min(100, 100 * p.baseTokens / scale) + '%';
    track.children[1].style.width = 100 * p.historyTokens / scale + '%';
    const keys = numbers.querySelectorAll('.budget-key b');
    keys[0].textContent = fmt(p.baseTokens);
    keys[1].textContent = fmt(p.historyTokens);
    keys[2].parentElement.hidden = !p.budget;
    keys[2].textContent = fmt(Math.max(0, p.budget - total));
    $('budget-receipt').textContent = p.lastInput == null ? '本线路在此窗口暂无上一轮实际输入用量。' :
      '上次回复实际输入 ' + fmt(p.lastInput) + ' tokens' +
      (p.lastCalls > 1 ? '（' + p.lastCalls + ' 次模型调用合计）' : '。');
    numbers.hidden = false;
  } catch {
    if (revision === budgetRevision) label.textContent = '暂时无法估算，重新打开可重试。';
  }
}
document.addEventListener('context-summary-changed', event => {
  if (event.detail?.thread === room?.thread) refreshBudgetPreview();
});
function renderContext(state) {
  if (!state) return;
  budget.value = state.contextBudget;
  cache.value = state.cacheMode;
  defaultKey.checked = state.defaultWindowKey === true;
  $('cache-controls').hidden = !state.cacheCapabilities?.windowKey;
  $('cache-unavailable').hidden = !!state.cacheCapabilities?.windowKey;
  $('kit-context-badge').textContent = '预算 ' + budgetBadgeLabel(state.contextBudget);
  refreshBudgetPreview();
}
function changeContext(settings) {
  return writeChat(async () => {
    await chatService.setContext(settings);
    Object.assign(room, settings);
  }, '窗口设置尚未保存。', () => changeContext(settings), { preserveIssue: true }).finally(() => renderContext(room));
}
budget.onchange = cache.onchange = () => changeContext({ contextBudget: Number(budget.value), cacheMode: cache.value });
let lineRevision = 0;
async function refreshLineDefault() {
  if (!room?.cacheCapabilities?.windowKey || !$('context-dialog').open) return;
  const active = room;
  const revision = ++lineRevision;
  try {
    const enabled = await chatService.defaultWindowKey();
    if (room === active && revision === lineRevision) defaultKey.checked = room.defaultWindowKey = enabled;
  } catch { /* Keep the last configuration confirmed by the gateway. */ }
}
function changeLineDefault(enabled) {
  lineRevision++;
  return writeChat(async () => {
    await chatService.setDefaultWindowKey(enabled);
    room.defaultWindowKey = enabled;
  }, '线路默认设置尚未保存。', () => changeLineDefault(enabled), { preserveIssue: true }).finally(() => renderContext(room));
}
defaultKey.onchange = () => changeLineDefault(defaultKey.checked);
$('options').onclick = () => { openPanel($('settings'), $('options')); };

// Preserve the existing local wallpaper preference from the earlier static mock.
const wallpaperKey = 'haven.chat.wallpaper';
const wallpaper = $('wallpaper');
const reset = $('reset-wallpaper');
function applyWallpaper(data) {
  document.body.classList.toggle('has-wallpaper', !!data);
  document.body.style.setProperty('--chat-wallpaper', data ? 'url("' + data + '")' : 'none');
}
try {
  const data = localStorage.getItem(wallpaperKey);
  if (data?.startsWith('data:image/jpeg;base64,')) applyWallpaper(data);
} catch {}
reset.onclick = () => {
  try {
    localStorage.removeItem(wallpaperKey);
    applyWallpaper(null);
    $('settings-status').textContent = '已恢复纸纹。';
  } catch { $('settings-status').textContent = '浏览器未允许清除底图。'; }
};
wallpaper.onchange = async () => {
  const file = wallpaper.files[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  wallpaper.disabled = reset.disabled = true;
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, 1440 / Math.max(img.width, img.height));
    const canvas = element('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#faf2e9';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', .78);
    localStorage.setItem(wallpaperKey, data);
    applyWallpaper(data);
    $('settings-status').textContent = '底图已保存在此浏览器。';
  } catch { $('settings-status').textContent = '图片无法保存，请试试较小的 JPEG 或 PNG。'; }
  finally { URL.revokeObjectURL(url); wallpaper.value = ''; wallpaper.disabled = reset.disabled = false; }
};

const vp = window.visualViewport;
function fitViewport() {
  if (!vp) return;
  const keyboard = document.activeElement === say && innerHeight - vp.height > 120;
  document.body.classList.toggle('keyboard-open', keyboard);
  document.body.style.setProperty('--view-height', vp.height + 'px');
  document.body.style.setProperty('--view-top', vp.offsetTop + 'px');
}
vp?.addEventListener('resize', fitViewport);
vp?.addEventListener('scroll', fitViewport);
say.addEventListener('blur', fitViewport);
fitViewport();
updateComposer();
loadRoom({ locateNote: true, locateMessage: true });
window.addEventListener('pageshow', event => {
  if (event.persisted && chatService.persistent && !busy) loadRoom();
});
