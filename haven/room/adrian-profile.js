import { chatService } from './service.js';
import { paintAvatar, readSavedAvatar, resetAvatar, saveAvatarFile } from './avatar-store.js';

const $ = id => document.getElementById(id);
const gateway = document.documentElement.dataset.chatStore === 'gateway';
const live = document.documentElement.hasAttribute('data-live-lab');

let activeView = 'home';
let currentPersona;
let busy = false;

function estimateTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) < 128) ascii++;
    else other += ch.codePointAt(0) > 0xffff ? 3 : 2;
  }
  return Math.ceil(ascii / 3) + other;
}

function setStatus(id, text, error = false) {
  const el = $(id);
  el.textContent = text;
  el.classList.toggle('error', error);
}

function paintToday() {
  const now = new Date();
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const pad = n => String(n).padStart(2, '0');
  $('stat-weekday').textContent = weekdays[now.getDay()];
  $('stat-date').textContent = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}`;
}

function paintAdrianAvatar(saved = readSavedAvatar('adrian')) {
  for (const img of [$('adrian-portrait'), $('adrian-avatar-preview')]) {
    paintAvatar(img, 'adrian', saved);
    if (!saved) img.src = '/room/assets/armchair-fawn.webp';
  }
}

function updateCounts() {
  const text = $('persona-text').value;
  const chars = Array.from(text).length;
  $('persona-count').textContent = `${chars} 字 · 约 ${estimateTokens(text)} tokens`;
}

function syncVersionBadges(version) {
  const label = 'v' + version;
  $('hero-version').textContent = label;
  $('menu-version').textContent = label;
  $('editor-version').textContent = label;
}

function showView(view) {
  activeView = view;
  for (const name of ['home', 'instructions', 'preview']) {
    $('view-' + name).hidden = name !== view;
  }
  $('top-back').hidden = view !== 'home';
  $('sub-back').hidden = view === 'home';
  if (view === 'instructions') loadVersions();
  if (view === 'preview') loadPreview();
}

function formatTime(raw) {
  if (!raw) return '';
  const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function buildVersionRow(item, latest) {
  const li = document.createElement('li');
  li.className = 'version-item' + (item.version === latest ? ' is-current' : '');

  const top = document.createElement('div');
  top.className = 'version-top';

  const info = document.createElement('div');
  info.className = 'version-info';
  const ver = document.createElement('strong');
  ver.textContent = 'v' + item.version;
  info.append(ver);
  if (item.version === latest) {
    const badge = document.createElement('span');
    badge.className = 'ver-tag';
    badge.textContent = '当前';
    info.append(badge);
  }
  const meta = document.createElement('span');
  meta.className = 'version-time';
  meta.textContent = `${formatTime(item.createdAt)} · ${item.characterCount} 字`;
  info.append(meta);
  top.append(info);

  const actions = document.createElement('div');
  actions.className = 'version-actions';

  const trimmed = item.instructions.trim();
  const chars = Array.from(trimmed);
  const longText = chars.length > 90;
  const snippet = document.createElement('p');
  snippet.className = 'version-snippet';
  let expanded = false;
  const paintSnippet = () => {
    if (!trimmed) snippet.textContent = '（空白记录）';
    else snippet.textContent = !longText || expanded ? trimmed : chars.slice(0, 90).join('') + '…';
  };
  paintSnippet();

  if (longText) {
    li.classList.add('is-clickable');
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'version-expand';
    toggleBtn.textContent = '展开全文';
    const flip = () => {
      expanded = !expanded;
      paintSnippet();
      toggleBtn.textContent = expanded ? '收起' : '展开全文';
    };
    toggleBtn.onclick = flip;
    snippet.onclick = flip;
    actions.append(toggleBtn);
  }

  if (item.version !== latest && gateway) {
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'version-restore';
    restore.textContent = '恢复此版';
    restore.onclick = () => saveInstructions(item.instructions, `已恢复 v${item.version} 的内容为新版本`);
    actions.append(restore);
  }

  if (actions.childNodes.length) top.append(actions);
  li.append(top, snippet);
  return li;
}

function renderVersions(versions) {
  const list = $('version-list');
  const blankPanel = $('blank-versions-panel');
  const blankList = $('blank-version-list');
  const countBadge = $('version-count');
  list.replaceChildren();
  blankList.replaceChildren();

  const latest = currentPersona?.version;
  const substantive = [];
  const blanks = [];
  for (const item of versions) {
    if (!item.instructions.trim() && item.version !== latest) blanks.push(item);
    else substantive.push(item);
  }

  if (countBadge) {
    countBadge.textContent = substantive.length ? `${substantive.length} 版` : '';
  }

  if (!substantive.length) {
    const empty = document.createElement('li');
    empty.className = 'version-item';
    const note = document.createElement('p');
    note.className = 'version-snippet';
    note.textContent = '保存第一版阿川档案后，历史版本会收在这里。';
    empty.append(note);
    list.append(empty);
  } else {
    for (const item of substantive) list.append(buildVersionRow(item, latest));
  }

  if (blankPanel) {
    blankPanel.hidden = blanks.length === 0;
    if (blanks.length) {
      $('blank-versions-summary').textContent = `查看 ${blanks.length} 条早先空白测试记录`;
      for (const item of blanks) blankList.append(buildVersionRow(item, latest));
    }
  }
}

async function loadVersions() {
  if (!gateway || !chatService.personaVersions) return;
  setStatus('versions-status', '正在读取版本记录…');
  try {
    const { versions } = await chatService.personaVersions();
    setStatus('versions-status', '');
    renderVersions(versions);
  } catch (error) {
    setStatus('versions-status', error.notice || '暂时读不到版本记录。', true);
  }
}

async function loadPreview() {
  if (!gateway || !chatService.personaPreview) {
    setStatus('preview-status', '请在本机小屋服务中查看实时注入预览。');
    $('preview-blocks').hidden = true;
    return;
  }
  setStatus('preview-status', '正在组装预览（不会发送模型请求）…');
  $('refresh-preview').disabled = true;
  try {
    const data = await chatService.personaPreview();
    $('preview-version').textContent = 'v' + data.version;
    $('preview-stable-text').textContent = data.stablePrefix || '';
    $('preview-stable-tokens').textContent = `约 ${estimateTokens(data.stablePrefix || '')} tokens`;
    const dynamic = (data.dynamicSuffix || '').trim();
    $('preview-dynamic-text').textContent = dynamic || '（当前窗口没有额外的动态日期或工具说明）';
    $('preview-dynamic-tokens').textContent = `约 ${estimateTokens(dynamic)} tokens`;
    const extraParts = [];
    if (data.conditionalArchivePrefix) {
      extraParts.push('【带工具查旧话时】\n' + data.conditionalArchivePrefix.withTools.trim());
      extraParts.push('【无工具查旧话时】\n' + data.conditionalArchivePrefix.withoutTools.trim());
    }
    if (data.offlineSuffix) {
      extraParts.push('【Ombre 离线降级时】\n' + data.offlineSuffix.trim());
    }
    $('preview-extra').hidden = extraParts.length === 0;
    $('preview-extra-text').textContent = extraParts.join('\n\n');
    $('preview-note').textContent = data.conditional || '';
    $('preview-blocks').hidden = false;
    setStatus('preview-status', data.available ? '' : '当前窗口绑定的日历或故事本尚未在该线路开启。');
  } catch (error) {
    $('preview-blocks').hidden = true;
    setStatus('preview-status', error.notice || '暂时无法读取注入预览。', true);
  } finally {
    $('refresh-preview').disabled = false;
  }
}

async function saveInstructions(instructions, successMessage) {
  if (!currentPersona || busy) return;
  if (instructions === currentPersona.instructions) {
    setStatus('persona-status', '内容和当前版本一样，无需重复保存。');
    return;
  }
  busy = true;
  $('persona-text').disabled = true;
  $('save-persona').disabled = true;
  setStatus('persona-status', '正在保存新版本…');
  try {
    const saved = await chatService.savePersona(currentPersona.version, instructions);
    currentPersona = saved;
    $('persona-text').value = saved.instructions;
    syncVersionBadges(saved.version);
    updateCounts();
    setStatus('persona-status', `${successMessage || '已保存为新版本'} v${saved.version}，下一条消息立即生效。`);
    await loadVersions();
  } catch (error) {
    if (error.status === 409) {
      await loadPersona(true);
      await loadVersions();
    } else {
      setStatus('persona-status', error.notice || '保存失败，请重试。', true);
    }
  } finally {
    busy = false;
    $('save-persona').disabled = $('persona-text').disabled = !currentPersona;
  }
}

async function loadPersona(preserveDraft = false) {
  if (!gateway || !chatService.persona) return;
  try {
    currentPersona = await chatService.persona();
    if (!preserveDraft) $('persona-text').value = currentPersona.instructions;
    else setStatus('persona-status', '其他页面已更新。草稿已保留，请核对最新版本后再保存。', true);
    $('save-persona').disabled = $('persona-text').disabled = false;
    syncVersionBadges(currentPersona.version);
    updateCounts();
  } catch (error) {
    currentPersona = null;
    setStatus('persona-status', error.notice || '暂时读不到角色档案，请刷新重试。', true);
  }
}

async function loadOverview() {
  if (!gateway) {
    $('profile-offline-notice').hidden = false;
    $('stat-memory').textContent = '静态预览';
    $('save-persona').disabled = true;
    $('persona-text').disabled = true;
    try {
      const list = await chatService.windows();
      $('stat-windows').textContent = String(list.length);
    } catch { $('stat-windows').textContent = '—'; }
    return;
  }
  const [windowsResult, routesResult] = await Promise.allSettled([
    chatService.windows(),
    chatService.routes()
  ]);
  if (windowsResult.status === 'fulfilled') {
    $('stat-windows').textContent = String(windowsResult.value.length);
  }
  if (routesResult.status === 'fulfilled') {
    const r = routesResult.value;
    const activeRoute = r.routes?.find(item => item.id === r.route);
    const scopeLabel = r.memoryScope === 'personal' ? 'Ombre 真实库'
      : r.memoryScope === 'synthetic' ? '隔离测试库'
      : live ? '未开启' : '本机模拟';
    $('stat-memory').textContent = scopeLabel;
    if (activeRoute) {
      const calText = activeRoute.calendarEnabled ? ' · 日历已开' : '';
      $('menu-route-summary').textContent = `${activeRoute.label} · ${r.model}${calText}`;
    }
  } else {
    $('stat-memory').textContent = '本机服务';
  }
  $('top-tools-link').hidden = !live;
  await loadPersona();
}

/* Events */
$('open-instructions').onclick = () => showView('instructions');
$('open-preview').onclick = () => showView('preview');
$('top-preview-btn').onclick = () => showView('preview');
$('jump-preview').onclick = () => showView('preview');
$('sub-back').onclick = () => showView('home');
$('refresh-preview').onclick = () => loadPreview();
$('persona-text').addEventListener('input', updateCounts);
$('save-persona').onclick = () => saveInstructions($('persona-text').value);

for (const chip of document.querySelectorAll('.template-chips button')) {
  chip.onclick = () => {
    if ($('persona-text').disabled) return;
    const current = $('persona-text').value;
    $('persona-text').value = (current ? current.trimEnd() + '\n' : '') + chip.dataset.snippet;
    updateCounts();
    $('persona-text').focus();
  };
}

/* Adrian Avatar Editor */
const avatarDialog = $('adrian-avatar-dialog');
const avatarFile = $('adrian-avatar-file');
const avatarReset = $('adrian-avatar-reset');

$('adrian-avatar-trigger').onclick = () => {
  paintAdrianAvatar();
  setStatus('adrian-avatar-status', '头像保存在这个浏览器里，聊天页同步生效。');
  avatarDialog.showModal();
};

avatarReset.onclick = () => {
  try {
    resetAvatar('adrian');
    paintAdrianAvatar(null);
    setStatus('adrian-avatar-status', '已恢复默认小鹿头像。');
  } catch {
    setStatus('adrian-avatar-status', '无法清除已保存的头像。', true);
  }
};

avatarFile.onchange = async () => {
  const file = avatarFile.files[0];
  if (!file) return;
  avatarFile.disabled = avatarReset.disabled = true;
  try {
    const saved = await saveAvatarFile('adrian', file);
    paintAdrianAvatar(saved);
    setStatus('adrian-avatar-status', 'Adrian 的头像已更新。');
  } catch {
    setStatus('adrian-avatar-status', '图片无法读取或保存，请换一张较小的 JPEG/PNG。', true);
  } finally {
    avatarFile.value = '';
    avatarFile.disabled = avatarReset.disabled = false;
  }
};

const profileThread = new URLSearchParams(location.search).get('thread');
if (profileThread && $('menu-wake-link')) {
  $('menu-wake-link').href = '/living/adrian/wake/?thread=' + encodeURIComponent(profileThread);
}

paintToday();
paintAdrianAvatar();
updateCounts();
$('save-persona').disabled = $('persona-text').disabled = true;
loadOverview();
if (location.hash === '#instructions') showView('instructions');
