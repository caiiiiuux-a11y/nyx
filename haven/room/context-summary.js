// Manual context-summary controls. The chat service remains responsible for
// selecting the active window; this module never guesses a thread.
const root = document.getElementById('context-summary');
if (root) {
  const status = document.getElementById('context-summary-status');
  const text = document.getElementById('context-summary-text');
  const compact = document.getElementById('context-summary-compact');
  const save = document.getElementById('context-summary-save');
  const clear = document.getElementById('context-summary-clear');
  const params = new URLSearchParams(location.search);
  let thread = params.get('thread') || window.__havenRoomState?.thread || '';
  let route = null, model = '', version = 0, eligibleRounds = 0, keptRounds = 0, hasSummary = false, dirty = false, requestBusy = false;
  let revision = 0;
  const disabledByMode = document.documentElement.dataset.chatStore !== 'gateway' || document.documentElement.hasAttribute('data-provider-lab') || document.documentElement.hasAttribute('data-memory-lab');
  function setStatus(message) { status.textContent = message; }
  function readableError(code, body) { const value = body?.notice || body?.error || body?.message; return (typeof value === 'string' ? value : value?.message) || `请求失败（${code}）`; }
  function stateLabel() {
    const base = hasSummary ? `已保留 ${Number.isFinite(keptRounds) ? keptRounds : 0} 轮原话` : '还没有手动摘要';
    return eligibleRounds > 0 ? `${base} · 可压缩 ${eligibleRounds} 轮` : `${base} · 没有可压缩的旧对话`;
  }
  function setEnabled(enabled) {
    root.dataset.disabled = enabled ? 'false' : 'true';
    text.disabled = !enabled || requestBusy || !hasSummary;
    compact.disabled = !enabled || requestBusy || eligibleRounds < 1 || dirty;
    save.disabled = !enabled || requestBusy || !hasSummary;
    clear.disabled = !enabled || requestBusy || !hasSummary;
  }
  async function readSummary(target = thread, { preserveDirty = true, notice = '' } = {}) {
    if (!target || disabledByMode) return;
    const reading = ++revision;
    setStatus('读取本窗口摘要…');
    try {
      const response = await fetch('/app/context/summary?thread=' + encodeURIComponent(target), { cache: 'no-store', credentials: 'same-origin' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(readableError(response.status, body)), { notice: readableError(response.status, body) });
      if (thread !== target || reading !== revision) return;
      if (dirty && preserveDirty && (body.route !== route || body.version !== version)) {
        setStatus('摘要已变更。可先复制你的修改，再重新载入最新摘要。');
        setEnabled(false);
        text.disabled = false;
        return;
      }
      version = Number.isFinite(body.version) ? body.version : 0;
      eligibleRounds = Number.isFinite(body.eligibleRounds) ? body.eligibleRounds : 0;
      keptRounds = Number.isFinite(body.keptRounds) ? body.keptRounds : 0;
      route = body.route ?? null;
      model = typeof body.model === 'string' ? body.model : model;
      const incoming = typeof body.summary === 'string' ? body.summary : '';
      hasSummary = !!incoming.trim();
      if (!preserveDirty || !dirty) { text.value = incoming; dirty = false; }
      setStatus((notice || stateLabel()) + (dirty ? ' · 编辑未保存' : ''));
      setEnabled(true);
    } catch (error) { if (thread === target) setStatus(error.notice || '暂时无法读取摘要，重新展开可重试。'); }
  }
  async function mutate(action) {
    if (!thread || requestBusy || disabledByMode || (action === 'compact' && eligibleRounds < 1) || ((action === 'save' || action === 'clear') && !hasSummary)) return;
    const target = thread; revision++; requestBusy = true; setEnabled(true);
    setStatus(action === 'compact' ? '正在压缩本窗口…' : action === 'clear' ? '正在清除摘要…' : '正在保存摘要…');
    try {
      const body = { thread: target, action, version, route, model };
      if (action === 'save') body.text = text.value;
      const response = await fetch('/app/context/summary', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const notice = readableError(response.status, result);
        if (response.status === 409) { await readSummary(target, { preserveDirty: true, notice }); return; }
        throw Object.assign(new Error(notice), { notice });
      }
      if (thread !== target) return;
      version = Number.isFinite(result.version) ? result.version : version;
      eligibleRounds = Number.isFinite(result.eligibleRounds) ? result.eligibleRounds : eligibleRounds;
      keptRounds = Number.isFinite(result.keptRounds) ? result.keptRounds : keptRounds;
      route = typeof result.route === 'string' ? result.route : route;
      model = typeof result.model === 'string' ? result.model : model;
      text.value = typeof result.summary === 'string' ? result.summary : '';
      hasSummary = !!text.value.trim(); dirty = false; setStatus(stateLabel());
      document.dispatchEvent(new CustomEvent('context-summary-changed', { detail: { thread: target, action } }));
    } catch (error) { if (thread === target) setStatus(error.notice || '摘要尚未保存，请稍后重试。'); }
    finally { requestBusy = false; setEnabled(!disabledByMode && !!thread); }
  }
  text.addEventListener('input', () => { dirty = true; compact.disabled = true; });
  document.getElementById('summary-reload').onclick = () => {
    if (!requestBusy && (!dirty || window.confirm('重新读取会替换尚未保存的摘要修改。继续吗？'))) {
      readSummary(thread,{preserveDirty:false});
    }
  };
  compact.onclick = () => mutate('compact'); save.onclick = () => mutate('save'); clear.onclick = () => mutate('clear');
  window.addEventListener('haven-room-changed', event => {
    const next = event.detail?.thread;
    if (!next || next === thread) return;
    thread = String(next); route = null; model = ''; version = 0; eligibleRounds = 0; keptRounds = 0; hasSummary = false; dirty = false; text.value = '';
    setEnabled(!disabledByMode); readSummary(thread, { preserveDirty: false });
  });
  document.getElementById('context-settings')?.addEventListener('toggle', event => { if (event.target.open && thread && !requestBusy) readSummary(thread, { preserveDirty: true }); });
  if (disabledByMode) { setStatus(document.documentElement.hasAttribute('data-provider-lab') || document.documentElement.hasAttribute('data-memory-lab') ? '此试验模式不支持手动摘要。' : '静态预览不支持手动摘要。'); setEnabled(false); }
  else if (thread) { setEnabled(true); readSummary(thread, { preserveDirty: false }); }
  else { setEnabled(false); setStatus('等待当前窗口…'); }
}
