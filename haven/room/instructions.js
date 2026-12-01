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

export function initInstructions({ getThread, enabled = true, onOpen, onChange } = {}) {
  const dialog = $('instructions-dialog');
  const open = $('kit-instructions');
  const badge = $('kit-instructions-badge');
  if (!dialog || !open || !enabled) {
    if (open) open.hidden = true;
    return { refresh() {}, refreshBadge() {} };
  }

  const listView = $('instructions-view-list');
  const editorView = $('instructions-view-editor');
  const list = $('instructions-list');
  const status = $('instructions-status');
  const subtitle = $('instructions-subtitle');
  const editorStatus = $('instruction-editor-status');
  const form = $('instruction-form');
  const idField = $('instruction-id');
  const titleField = $('instruction-title');
  const groupField = $('instruction-group');
  const textField = $('instruction-text');
  const saveBtn = $('instruction-save-btn');
  const deleteBtn = $('instruction-delete');
  const file = $('instruction-file');

  let items = [];
  let originalText = '';
  let requestVersion = 0;

  const thread = () => getThread?.() || 'window';
  const setStatus = text => { status.textContent = text || ''; };
  const setEditorStatus = text => { editorStatus.textContent = text || ''; };

  function updateSummary() {
    const active = items.filter(item => item.enabled).length;
    const total = items.length;
    subtitle.textContent = total ? `本窗已启用 ${active} / ${total} 条 · 仅对当前窗口生效` : '存入常用指令，按窗口自由勾选';
    if (badge) {
      badge.hidden = total === 0;
      badge.textContent = total ? `${active}/${total}` : '';
      badge.classList.toggle('is-active', active > 0);
    }
    onChange?.({ active, total });
  }

  function showList() {
    editorView.hidden = true;
    listView.hidden = false;
    setEditorStatus('');
  }

  function showEditor(item = null) {
    listView.hidden = true;
    editorView.hidden = false;
    setEditorStatus('');
    if (item) {
      idField.value = String(item.id ?? '');
      titleField.value = item.title || '';
      groupField.value = item.group || '';
      textField.value = item.text || '';
      originalText = item.text || '';
      $('instruction-editor-title').textContent = '编辑指令';
      deleteBtn.hidden = false;
    } else {
      idField.value = '';
      titleField.value = '';
      groupField.value = '';
      textField.value = '';
      originalText = '';
      $('instruction-editor-title').textContent = '新建指令';
      deleteBtn.hidden = true;
    }
    titleField.focus();
  }

  async function refresh({ silent = false } = {}) {
    const version = ++requestVersion;
    if (!silent) setStatus('正在读取指令库…');
    try {
      const result = await gatewayRequest('instructions?thread=' + encodeURIComponent(thread()));
      if (version !== requestVersion) return;
      items = Array.isArray(result?.items) ? result.items : [];
      updateSummary();
      render();
      setStatus('');
    } catch (error) {
      if (version !== requestVersion) return;
      items = [];
      updateSummary();
      render();
      if (!silent) setStatus(error?.notice || '指令库暂时无法读取。');
    }
  }

  async function toggle(item, nextEnabled) {
    const previous = item.enabled;
    item.enabled = nextEnabled;
    updateSummary();
    render();
    try {
      const result = await gatewayRequest('instructions', {
        thread: thread(), action: 'toggle', id: Number(item.id), enabled: nextEnabled
      });
      if (Array.isArray(result?.items)) items = result.items;
      updateSummary();
      render();
    } catch (error) {
      item.enabled = previous;
      updateSummary();
      render();
      setStatus(error?.notice || '指令开关暂时无法保存。');
    }
  }

  async function renameGroup(group) {
    const next = window.prompt('重命名分组', group === '未分组' ? '' : group);
    if (next == null || next.trim() === group) return;
    setStatus('正在重命名分组…');
    try {
      const result = await gatewayRequest('instructions', {
        thread: thread(), action: 'renameGroup', oldGroup: group === '未分组' ? '' : group, group: next.trim()
      });
      if (Array.isArray(result?.items)) items = result.items;
      updateSummary();
      render();
      setStatus('');
    } catch (error) { setStatus(error?.notice || '分组名称暂时无法保存。'); }
  }

  async function removeCurrent() {
    const id = Number(idField.value);
    if (!id) return;
    const currentTitle = titleField.value.trim() || '这条指令';
    if (!window.confirm(`确定从指令库删除「${currentTitle}」吗？\n历史聊天记录不会受影响。`)) return;
    deleteBtn.disabled = saveBtn.disabled = true;
    setEditorStatus('正在删除…');
    try {
      const result = await gatewayRequest('instructions', { thread: thread(), action: 'delete', id });
      if (Array.isArray(result?.items)) items = result.items;
      updateSummary();
      render();
      showList();
    } catch (error) {
      setEditorStatus(error?.notice || '暂时无法删除这条指令。');
    } finally {
      deleteBtn.disabled = saveBtn.disabled = false;
    }
  }

  function render() {
    list.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'instruction-empty';
      const heading = document.createElement('strong');
      heading.textContent = '指令库还是空的';
      const hint = document.createElement('p');
      hint.textContent = '可以把以前写好的 .txt / .md 原文直接导进来，或点「新建」存几条常用指令。之后在每个窗口按需勾选，互不串窗。';
      const actions = document.createElement('div');
      actions.className = 'instruction-empty-actions';
      const imp = document.createElement('button');
      imp.type = 'button'; imp.className = 'btn-soft-sm'; imp.textContent = '导入 .txt / .md';
      imp.onclick = () => file.click();
      const add = document.createElement('button');
      add.type = 'button'; add.className = 'btn-brass-sm'; add.textContent = '＋ 新建第一条';
      add.onclick = () => showEditor(null);
      actions.append(imp, add);
      empty.append(heading, hint, actions);
      list.append(empty);
      return;
    }

    for (const [group, members] of groupItems(items)) {
      const section = document.createElement('details');
      section.className = 'instruction-group';
      section.open = true;

      const summary = document.createElement('summary');
      const caret = document.createElement('span');
      caret.className = 'instruction-group-caret';
      caret.textContent = '▾';
      caret.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 'instruction-group-name';
      name.textContent = group;

      const count = document.createElement('span');
      count.className = 'instruction-count';
      count.textContent = `${members.filter(item => item.enabled).length}/${members.length}`;

      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'instruction-rename';
      rename.textContent = '重命名';
      rename.title = `重命名「${group}」分组`;
      rename.onclick = event => { event.preventDefault(); event.stopPropagation(); renameGroup(group); };

      summary.append(caret, name, count, rename);
      section.append(summary);

      const cards = document.createElement('div');
      cards.className = 'instruction-cards';

      for (const item of members) {
        const row = document.createElement('article');
        row.className = 'instruction-row' + (item.enabled ? ' is-enabled' : '');

        const check = document.createElement('button');
        check.type = 'button';
        check.className = 'instruction-check';
        check.setAttribute('aria-pressed', String(Boolean(item.enabled)));
        check.setAttribute('aria-label', `${item.enabled ? '取消' : '启用'}「${item.title || '未命名指令'}」`);
        check.textContent = item.enabled ? '✓' : '';
        check.onclick = () => toggle(item, !item.enabled);

        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'instruction-copy';
        copy.title = '查看或编辑原文';
        const title = document.createElement('strong');
        title.textContent = item.title || '未命名指令';
        const preview = document.createElement('span');
        preview.textContent = esc(item.text).replace(/\s+/g, ' ').slice(0, 120);
        copy.append(title, preview);
        copy.onclick = () => showEditor(item);

        const chevron = document.createElement('span');
        chevron.className = 'instruction-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        chevron.textContent = '›';

        row.append(check, copy, chevron);
        cards.append(row);
      }

      section.append(cards);
      list.append(section);
    }
  }

  open.onclick = () => {
    onOpen?.();
    showList();
    dialog.showModal();
    refresh();
  };
  $('close-instructions').onclick = () => dialog.close();
  $('instruction-new').onclick = () => showEditor(null);
  $('instruction-import').onclick = () => file.click();
  $('instruction-import-inline').onclick = () => file.click();
  $('instruction-back').onclick = showList;
  deleteBtn.onclick = removeCurrent;

  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      dialog.close();
    }
  });

  file.onchange = async () => {
    const source = file.files?.[0];
    file.value = '';
    if (!source) return;
    try {
      if (source.size > 128000 || !/\.(txt|md)$/i.test(source.name)) throw Error();
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await source.arrayBuffer());
      if (content.length > 32000) {
        const msg = '每条指令最多 32000 字。';
        if (editorView.hidden) setStatus(msg); else setEditorStatus(msg);
        return;
      }
      if (editorView.hidden) showEditor(null);
      originalText = content;
      textField.value = content;
      if (!titleField.value.trim()) titleField.value = source.name.replace(/\.(txt|md)$/i, '') || source.name;
      setEditorStatus(`已读入「${source.name}」，确认标题与分组后点右上角「保存」。`);
    } catch {
      const msg = '文件无法读取，请使用 UTF-8 编码的 TXT 或 MD。';
      if (editorView.hidden) setStatus(msg); else setEditorStatus(msg);
    }
  };

  form.onsubmit = async event => {
    event.preventDefault();
    const title = titleField.value.trim();
    const text = originalText.replace(/\r\n?/g, '\n') === textField.value ? originalText : textField.value;
    if (!title || !text.trim()) { setEditorStatus('请填写指令名称和正文内容。'); return; }
    const payload = { thread: thread(), action: 'save', title, group: groupField.value.trim(), text };
    if (idField.value && Number(idField.value) > 0) payload.id = Number(idField.value);
    saveBtn.disabled = deleteBtn.disabled = true;
    setEditorStatus('正在保存…');
    try {
      const result = await gatewayRequest('instructions', payload);
      if (Array.isArray(result?.items)) items = result.items;
      updateSummary();
      render();
      showList();
    } catch (error) {
      setEditorStatus(error?.notice || '指令暂时无法保存。');
    } finally {
      saveBtn.disabled = deleteBtn.disabled = false;
    }
  };

  dialog.addEventListener('close', showList);
  return { refresh, refreshBadge: () => refresh({ silent: true }) };
}
