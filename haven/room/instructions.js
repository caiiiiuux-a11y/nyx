import { gatewayRequest } from './gateway-adapter.js';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '');

function groupItems(items) {
  const groups = new Map();
  for (const item of items) {
    const key = item.group?.trim() || '未分组';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

export function initInstructions({ getThread, enabled = true } = {}) {
  const dialog = $('instructions-dialog');
  const open = $('kit-instructions');
  if (!dialog || !open || !enabled) {
    if (open) open.hidden = true;
    return { refresh() {} };
  }

  const list = $('instructions-list');
  const status = $('instructions-status');
  const form = $('instruction-form');
  const idField = $('instruction-id');
  const titleField = $('instruction-title');
  const groupField = $('instruction-group');
  const textField = $('instruction-text');
  const file = $('instruction-file');
  let items = [];
  let originalText = '';
  let requestVersion = 0;

  const setStatus = text => { status.textContent = text || ''; };
  const thread = () => getThread?.() || 'window';
  const refresh = async () => {
    const version = ++requestVersion;
    setStatus('正在读取共享指令…');
    try {
      const result = await gatewayRequest('instructions?thread=' + encodeURIComponent(thread()));
      if (version !== requestVersion) return;
      items = Array.isArray(result?.items) ? result.items : [];
      render();
      setStatus(items.length ? '' : '还没有共享指令，先添加一条吧。');
    } catch (error) {
      if (version !== requestVersion) return;
      items = [];
      render();
      setStatus(error?.notice || '共享指令暂时无法读取。');
    }
  };

  function clearEditor() {
    idField.value = '';
    titleField.value = '';
    groupField.value = '';
    textField.value = '';
    originalText = '';
    $('instruction-editor-title').textContent = '添加指令';
  }

  function edit(item) {
    idField.value = String(item.id ?? '');
    titleField.value = item.title || '';
    groupField.value = item.group || '';
    textField.value = item.text || '';
    originalText = item.text || '';
    $('instruction-editor-title').textContent = '编辑指令';
    titleField.focus();
  }

  async function toggle(item, enabledValue) {
    try {
      const result = await gatewayRequest('instructions', { thread: thread(), action: 'toggle', id: Number(item.id), enabled: enabledValue });
      items = Array.isArray(result?.items) ? result.items : items.map(current => current.id === item.id ? { ...current, enabled: enabledValue } : current);
      render();
    } catch (error) { setStatus(error?.notice || '指令开关暂时无法保存。'); }
  }

  async function renameGroup(group) {
    const next = window.prompt('重命名分组', group === '未分组' ? '' : group);
    if (next == null || !next.trim() || next.trim() === group) return;
    setStatus('正在重命名分组…');
    try {
      await gatewayRequest('instructions', { thread: thread(), action: 'renameGroup', oldGroup: group === '未分组' ? '' : group, group: next.trim() });
      await refresh();
    } catch (error) { setStatus(error?.notice || '分组名称暂时无法保存。'); }
  }

  function render() {
    list.replaceChildren();
    for (const [group, members] of groupItems(items)) {
      const section = document.createElement('section');
      section.className = 'instruction-group';
      const heading = document.createElement('header');
      const name = document.createElement('h3');
      name.textContent = group;
      const count = document.createElement('span');
      count.className = 'instruction-count';
      count.textContent = `${members.filter(item => item.enabled !== false).length}/${members.length} 已启用`;
      const rename = document.createElement('button');
      rename.type = 'button'; rename.className = 'instruction-rename'; rename.textContent = '重命名'; rename.title = `重命名${group}分组`;
      rename.onclick = () => renameGroup(group);
      heading.append(name, count, rename);
      section.append(heading);
      for (const item of members) {
        const row = document.createElement('article');
        row.className = 'instruction-row';
        const copy = document.createElement('button');
        copy.type = 'button'; copy.className = 'instruction-copy'; copy.title = '编辑这条指令';
        const title = document.createElement('strong'); title.textContent = item.title || '未命名指令';
        const preview = document.createElement('span'); preview.textContent = esc(item.text).replace(/\s+/g, ' ').slice(0, 88);
        copy.append(title, preview); copy.onclick = () => edit(item);
        const toggleButton = document.createElement('button');
        toggleButton.type = 'button'; toggleButton.className = 'instruction-toggle';
        toggleButton.setAttribute('aria-pressed', String(item.enabled !== false));
        toggleButton.textContent = item.enabled ? '已开启' : '未开启';
        toggleButton.onclick = () => toggle(item, item.enabled === false);
        row.append(copy, toggleButton); section.append(row);
      }
      list.append(section);
    }
  }

  open.onclick = () => { dialog.showModal(); refresh(); };
  $('instruction-new').onclick = () => { clearEditor(); titleField.focus(); };
  $('instruction-refresh').onclick = refresh;
  file.onchange = async () => {
    const source = file.files?.[0];
    file.value = '';
    if (!source) return;
    try {
      if (source.size > 128000 || !/\.(txt|md)$/i.test(source.name)) throw Error();
      const content = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await source.arrayBuffer());
      if (content.length > 32000) { setStatus('每条指令最多 32000 字。'); return; }
      clearEditor();
      originalText = content;
      textField.value = content;
      titleField.value = source.name;
    }
    catch { setStatus('文件无法读取，请使用 UTF-8 编码的 TXT 或 MD。'); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const title = titleField.value.trim(), text = originalText.replace(/\r\n?/g,'\n') === textField.value ? originalText : textField.value;
    if (!title || !text.trim()) { setStatus('请填写标题和指令内容。'); return; }
    const payload = { thread: thread(), action: 'save', title, group: groupField.value.trim(), text };
    if (idField.value && Number(idField.value) > 0) payload.id = Number(idField.value);
    form.querySelector('button[type="submit"]').disabled = true;
    setStatus('正在保存…');
    try { await gatewayRequest('instructions', payload); clearEditor(); await refresh(); }
    catch (error) { setStatus(error?.notice || '指令暂时无法保存。'); }
    finally { form.querySelector('button[type="submit"]').disabled = false; }
  };
  dialog.addEventListener('close', clearEditor);
  return { refresh };
}
