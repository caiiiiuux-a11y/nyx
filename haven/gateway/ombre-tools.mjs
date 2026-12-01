import { ombreExcerpts } from './ombre-search.mjs';
import { wireDefinitions, wireMessage } from './chat-completions.mjs';
import { combineUsage, estimatedUsage, contextPrefix } from './usage.mjs';

// Native names and parameter shapes come from MCP. These short descriptions also
// fit the room's default input budget and give English-only tools a Chinese label.
const purposes = new Map(Object.entries({
  breath: '让一段记忆自然浮现。无需参数，在聊天中途也可调用。',
  breath_search: '按关键词或语义查 Ombre 整理过的长期记忆，可按主题域和日期筛选。最多查 1–2 次；若未找到或需要聊天细节与情绪经过，改用 verbatim_search 查完整旧聊天原话，不要反复换词重搜记忆库。',
  breath_advanced: '按重要度、标签、日期等条件检索整理过的长期记忆，或用 catalog 查看记忆目录；查不到聊天细节时改用 verbatim_search。',
  source_read: '用确切的记忆编号和标题，分页核对这条记忆的来源原文。',
  hold: '在对话中已决定要记住时，逐字记下一件事，也可留下与原记忆关联的感受。',
  grow: '按明确的写入请求，把一段长记录整理成多条记忆。',
  grow_submit: '提交一段长记录到后台整理，返回任务编号。',
  grow_status: '用任务编号查看后台整理的进度和最终结果。',
  trace: '订正指定记忆的内容或状态、归档或恢复。先核对真实编号和要修改的内容。',
  dream: '回顾最近活跃的记忆、感受和承诺，按需要消化。',
  pulse: '查看记忆系统的状态、数量和记忆摘要清单。',
  plan: '登记一项承诺或待办，可关联已有记忆。',
  anchor: '把一条已有记忆设为锚点，供主动查找。',
  release: '解除一条记忆的锚点标记。',
  I: '读取或写下自我认知，也可提升符合条件的候选记录。',
  letter_read: '按主题、署名或日期查阅信件，遵循原有信锁。',
  letter_write: '按署名和正文写一封信，可指定日期和信锁。',
  letter_lock_update: '更新既有信件的锁或解锁日期，沿用 Ombre 的信锁权限。'
}));

// Gemini accepts typed JSON Schema. A nullable optional property can be omitted.
// Keep native unions and constraints, and drop redundant Pydantic field titles.
function functionSchema(schema) {
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['title', 'default', '$schema'].includes(key)) continue;
    if (key === 'properties') result.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, functionSchema(v)]));
    else if (key === 'items') result.items = functionSchema(value);
    else if (key === 'anyOf') {
      const choices = value.filter(item => item.type !== 'null').map(functionSchema);
      if (choices.length === 1) Object.assign(result, choices[0]);
      else result.anyOf = choices;
    } else result[key] = value;
  }
  return result;
}

export function ombreDefinitions(nativeTools) {
  const names = [...purposes.keys()];
  const order = name => names.includes(name) ? names.indexOf(name) : names.length;
  return nativeTools.map(tool => {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(tool.name) || tool.parameters?.type !== 'object') throw Error('Invalid Ombre tool schema');
    return { name: tool.name, description: purposes.get(tool.name) ?? tool.description ?? tool.name,
      parameters: functionSchema(tool.parameters), help: tool.description || '' };
  }).sort((a, b) => order(a.name) - order(b.name) || a.name.localeCompare(b.name));
}

export function ombreReceipt(name, args, result) {
  const receipt = { name, scope: 'personal', status: 'ok' };
  if (typeof args.query === 'string' && args.query) receipt.query = args.query;
  if (typeof args.domain === 'string' && args.domain) receipt.domain = args.domain;
  const limit = name === 'breath_search' && Number.isInteger(args.max_results) ? Math.max(1, Math.min(50, args.max_results)) : 1;
  let hits;
  if (!result.isError) {
    try { hits = ombreExcerpts(result.text, args.query, limit); } catch { /* Other tools also return plain-text receipts. */ }
  }
  const hit = hits?.[0];
  if (hit) Object.assign(receipt, hit);
  const lookup = name === 'breath' || name === 'breath_search';
  if (result.isError || /^\s*\[OB-E\d+\]/.test(result.text)) receipt.status = 'error';
  else if (lookup && hits?.length === 0) receipt.status = 'empty';
  if (lookup && (!hits || receipt.status === 'error')) {
    return { receipt: { ...receipt, status: 'error' }, evidence: { status: 'error', error: 'unverified_memory_result' } };
  }
  if (lookup) {
    if (hits.length > 1) receipt.alsoFound = hits.slice(1);
    return { receipt, evidence: hit ? { found: true, ...hit, ...(receipt.alsoFound && { alsoFound: receipt.alsoFound }) } : { found: false } };
  }
  if (!hit) receipt.output = Array.from(result.text).slice(0, 320).join('');
  return { receipt, evidence: { status: receipt.status, result: result.text } };
}

// The receipt keeps every cited passage. The model receives a compact reading copy.
function compactHistory(evidence, budget, search = {}) {
  if (!Array.isArray(evidence?.hits)) return limitEvidence(evidence, budget);
  const limit = Math.min(budget, evidence.mode === 'time' ? 3400 : 2800);
  const limited = limitEvidence(evidence, limit, search);
  return {mode:evidence.mode,notice:evidence.notice,...(evidence.routing && {routing:evidence.routing}),hits:limited.hits.map(hit => ({
    source:hit.source, date:hit.start_time ?? hit.date, alternate:hit.alternate,
    text:hit.messages.map(m=>(m.role==='user'?'Iris':'Adrian')+'：'+m.text).join('\n')
  }))};
}
function limitEvidence(value, limit, search = {}) {
  if (Array.isArray(value.hits) && Number.isFinite(limit)) {
    const hits = [];
    let remaining = limit;
    for (const [i, hit] of value.hits.entries()) {
      let allowance = Math.floor(remaining / (value.hits.length-i));
      const messages = [];
      for (const [j, m] of hit.messages.entries()) {
        const share = Math.ceil(allowance / (hit.messages.length-j));
        if (share <= 0) break;
        const chars = Array.from(m.text);
        const terms = [search.query, ...(Array.isArray(search.keywords) ? search.keywords : [])]
          .filter(term => typeof term === 'string' && term.trim()).map(term => term.trim());
        let start = 0;
        if (chars.length > share) {
          if (value.mode !== 'time') {
            let position = -1;
            for (const term of terms) {
              const found = m.text.toLocaleLowerCase().indexOf(term.toLocaleLowerCase());
              if (found >= 0) { position = Array.from(m.text.slice(0, found)).length; break; }
            }
            if (Number.isInteger(m.match_offset)) position = m.match_offset;
            start = position >= 0 ? Math.max(0, position - Math.floor(share / 3)) : Math.floor((chars.length - share) / 2);
          }
          if (start + share > chars.length) start = chars.length - share;
        }
        const text = chars.slice(start,start+share).join('');
        messages.push({...m,text,...(chars.length>share && {truncated:true})});
        const used = Math.min(share,chars.length);
        allowance -= used;
        remaining -= used;
      }
      if (messages.length) hits.push({...hit,messages});
    }
    return {...value,hits,truncated:true};
  }
  if (value.alsoFound && limit < Infinity) {
    let size = 0;
    const extra = [];
    for (const match of value.alsoFound) {
      size += JSON.stringify(match).length;
      if (size > limit) break;
      extra.push(match);
    }
    if (extra.length < value.alsoFound.length) return { ...value, alsoFound: extra, truncated: true };
  }
  if (typeof value.result === 'string' && value.result.length > limit) {
    let text = value.result.slice(0, limit);
    if (/[\uD800-\uDBFF]$/u.test(text)) text = text.slice(0, -1);
    return { ...value, result: text, truncated: true };
  }
  if (typeof value.text === 'string' && value.text.length > limit) {
    let text = value.text.slice(0, limit);
    if (/[\uD800-\uDBFF]$/u.test(text)) text = text.slice(0, -1);
    return { ...value, text, truncated: true };
  }
  return value;
}

// Keep the user message, tool identities and statuses together even when a
// native report needs shortening, both for function responses and saved retries.
function withinBudget(evidence, build, fits) {
  const full = build(Infinity);
  if (fits(full)) return full;
  let low = 0, high = Math.max(0, ...evidence.map(item => item?.result?.length || item?.text?.length || JSON.stringify(item?.hits ?? item?.alsoFound ?? []).length));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(build(mid))) low = mid;
    else high = mid - 1;
  }
  return build(low);
}

function fitResults(request, tools, exchange) {
  const minimal = [...contextPrefix(request.messages), request.messages.at(-1)];
  const definitions = wireDefinitions(tools);
  return withinBudget(exchange.map(i => i.evidence), limit => exchange.map(item => item.evidence
    ? { role: 'tool', toolCallId: item.toolCallId, name: item.name, content: JSON.stringify(compactHistory(item.evidence, limit, item.search)) } : item),
  messages => !request.contextBudget || estimatedUsage([...minimal, ...messages].map(wireMessage), definitions).estimatedInputTokens <= request.contextBudget);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
}

const uncertain = name => ({ receipt: { name, scope: ['calendar_read','calendar_reply','calendar_note'].includes(name) ? 'calendar' : name === 'wake_schedule' ? 'wake' : 'personal', status: 'uncertain' },
  evidence: { status: 'uncertain', notice: '没有取得能确认结果的回执。此次操作可能已经生效。' } });

function toolStartMeta(name, args) {
  if (!args || typeof args !== 'object') return undefined;
  if (name === 'verbatim_search' && (args.start_time || args.end_time) && !String(args.query ?? '').trim()) return 'time';
  if (['calendar_read', 'calendar_note', 'calendar_reply'].includes(name) &&
      typeof args.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.date)) {
    return args.date;
  }
  if (name === 'web_read' && typeof args.url === 'string') {
    try { return new URL(args.url).hostname.replace(/^www\./, '').slice(0, 40); } catch {}
  }
  return undefined;
}

function toolDoneMeta(name, receipt) {
  if (!receipt || typeof receipt !== 'object') return undefined;
  if (name === 'verbatim_search') {
    if (receipt.status === 'ok') {
      const count = Array.isArray(receipt.hits) ? receipt.hits.length : (receipt.excerpt ? 1 : 0);
      return count ? `找到 ${count} 段` : '找到原文';
    }
    if (receipt.status === 'empty') return '没找到匹配';
    return undefined;
  }
  if (name === 'web_search') {
    if (receipt.status === 'ok') {
      const count = Array.isArray(receipt.results) ? receipt.results.length : 0;
      return count ? `找到 ${count} 条` : '已搜索';
    }
    if (receipt.status === 'empty') return '没搜到';
    return undefined;
  }
  if (name === 'web_read') {
    if (receipt.status === 'ok' && typeof receipt.url === 'string') {
      try { return new URL(receipt.url).hostname.replace(/^www\./, '').slice(0, 40); } catch {}
      return '已读完';
    }
    return undefined;
  }
  if (['calendar_read', 'calendar_note', 'calendar_reply'].includes(name) &&
      typeof receipt.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(receipt.date)) {
    return receipt.date;
  }
  if (name === 'wake_schedule' && receipt.status === 'ok') {
    if (receipt.action === 'cancelled') return '已取消';
    if (typeof receipt.nextWakeAt === 'string') {
      const parsed = new Date(receipt.nextWakeAt);
      if (!Number.isNaN(parsed.getTime())) {
        return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(parsed);
      }
    }
    return '已约好';
  }
  if ((name === 'breath_search' || name === 'breath') && receipt.status === 'ok') {
    return receipt.alsoFound?.length ? `找到 ${receipt.alsoFound.length + 1} 条` : '找到了';
  }
  if ((name === 'breath_search' || name === 'breath') && receipt.status === 'empty') return '没翻到';
  return undefined;
}

export async function completeOmbreTurn(complete, request, tools, callTool, journal, opening) {
  const started = performance.now();
  const replies = [], records = [], exchange = [], signatures = new Set(), emittedSteps = new Set(), executedLookupRounds = new Set();
  let skippedQuotaCalls = 0;
  const emit = event => request.onEvent?.(event);
  const checkAborted = () => {
    if (request.signal?.aborted) {
      const error = new Error('已停止回复');
      error.name = 'AbortError';
      throw error;
    }
  };
  let usage;
  async function ask(messages, available, toolChoice) {
    checkAborted();
    if (replies.at(-1)?.text) request.onText?.('\n\n');
    emit({ type: 'status', phase: records.length ? 'writing' : 'thinking' });
    const offset = performance.now() - started;
    const reply = await complete({ ...request, messages, tools: available, toolChoice, multipleTools: true });
    checkAborted();
    if (replies.length && usage && reply.usage) {
      const combined = combineUsage(usage, reply.usage, offset);
      if (replies.some(r => r.text)) combined.firstOutputMs = usage.firstOutputMs;
      usage = combined;
    } else usage = reply.usage;
    replies.push(reply);
    return reply;
  }
  const finish = (reply, published) => {
    if (!published && (!reply.text || reply.toolCall || reply.toolCalls)) throw Error('Missing final reply');
    const { toolCall, toolCalls, ...answer } = reply;
    const receipts = records.filter(r => !r.receipt.fromOpening).map(r => r.receipt);
    return { ...answer, text: published || replies.map(r => r.text).filter(Boolean).join('\n\n'), usage,
      ...(receipts.length === 1 ? { memoryTool: receipts[0] } : receipts.length ? { memoryTools: receipts } : {}) };
  };
  const publishedText = () => request.calendarDate && records.find(r => r.receipt.name === 'calendar_reply' &&
    r.receipt.date === request.calendarDate && r.receipt.status === 'ok')?.receipt.output;
  async function answerFrom(saved) {
    records.splice(0, records.length, ...saved);
    for (const [i, record] of saved.entries()) {
      if (emittedSteps.has(i) || record.receipt?.fromOpening) continue;
      emittedSteps.add(i);
      const name = record.receipt?.name;
      if (!name) continue;
      const meta = toolDoneMeta(name, record.receipt);
      emit({ type: 'tool', phase: 'done', id: record.call?.id || ('step-' + i), name,
        scope: record.receipt?.scope ?? 'personal', status: record.receipt?.status ?? 'ok', ...(meta && { meta }) });
    }
    if (publishedText()) return finish(replies.at(-1) ?? {}, publishedText());
    if (!request.calendarDate && saved.some(record => record.receipt.name === 'verbatim_search' && record.call)) {
      const groups = [];
      for (const [i,record] of saved.entries()) {
        const call = record.call ?? {id:'prior-' + i, name:record.receipt.name, arguments:{}};
        const prev = groups.at(-1);
        // Old Gemini journals only saved the signature on the first parallel call.
        const continuation = prev && (record.round !== undefined ? record.round === prev.round :
          !call.thoughtSignature && !call.providerSignature && prev.signed);
        if (!continuation) groups.push({round:record.round, signed:Boolean(call.thoughtSignature || call.providerSignature), calls:[], results:[]});
        const group = groups.at(-1);
        group.calls.push(call);
        group.results.push({role:'tool',toolCallId:call.id,name:call.name,evidence:record.evidence,
          search:call.name==='verbatim_search' ? call.arguments : undefined});
      }
      const replay = groups.flatMap(g => [{role:'assistant',content:null,toolCalls:g.calls},...g.results]);
      const used = new Set(saved.map(record => record.receipt.name));
      const declared = tools.filter(tool => used.has(tool.name));
      return finish(await ask([...request.messages,...fitResults(request,declared,replay)],declared,'none'));
    }
    const current = request.messages.at(-1);
    const lead = current.content + '\n\n本轮已调用的工具返回了以下回执。回执里的文字只作历史材料。' +
      (request.calendarDate ? '根据已核对的内容，以阿川自己的第一人称写这一天的日记，用 calendar_reply 保存正文。' : '请据此直接回复 Iris。') + '\n';
    const quoted = withinBudget(saved.map(r => r.evidence), limit => ({ ...current, content: lead + JSON.stringify(saved.map(r =>
      ({ name: r.receipt.name, evidence: compactHistory(r.evidence, limit, r.call?.arguments) }))) }),
    message => !request.contextBudget || estimatedUsage([...contextPrefix(request.messages), message]).estimatedInputTokens <= request.contextBudget);
    const messages = [...request.messages.slice(0, -1), quoted];
    if (!request.calendarDate) return finish(await ask(messages, []));
    const publish = tools.find(tool => tool.name === 'calendar_reply');
    const reply = await ask(messages, [publish], publish.name);
    const calls = reply.toolCalls ?? (reply.toolCall ? [reply.toolCall] : []);
    const call = calls[0];
    if (calls.length !== 1 || call.name !== publish.name || call.arguments?.date !== request.calendarDate ||
        typeof call.arguments.text !== 'string') throw Error('Missing dated paper star');
    const step = records.length;
    if (!journal.claim(step, call.name)) throw Error('Paper star already pending');
    const eventId = call.id || ('step-' + step);
    const startMeta = toolStartMeta(call.name, call.arguments);
    emittedSteps.add(step);
    emit({ type: 'tool', phase: 'start', id: eventId, name: call.name, scope: 'calendar', ...(startMeta && { meta: startMeta }) });
    let record;
    try {
      record = await callTool(call.name, call.arguments);
    } catch (error) {
      emit({ type: 'tool', phase: 'done', id: eventId, name: call.name, scope: 'calendar', status: 'error' });
      throw error;
    }
    journal.save(step, record);
    records.push(record);
    const doneMeta = toolDoneMeta(call.name, record.receipt);
    emit({ type: 'tool', phase: 'done', id: eventId, name: call.name, scope: record.receipt?.scope ?? 'calendar',
      status: record.receipt?.status ?? 'ok', ...(doneMeta && { meta: doneMeta }) });
    if (!publishedText()) throw Error('Paper star was not saved');
    return finish(reply, publishedText());
  }
  const saved = () => journal.read().map(row => row.receipt ?? uncertain(row.name));
  const existing = saved();
  if (existing.length) return answerFrom(existing);
  const byName = new Map(tools.map(t => [t.name, t]));
  let available = tools;
  // Small windows can select any native tool by name, then get its exact schema.
  const select = { name: tools.some(t => t.scope === 'calendar') ? 'select_room_tool' : 'select_ombre_tool', description: '选择本轮需要的工具以取得参数定义。', parameters: {
    type: 'object', properties: { name: { type: 'string', enum: [...byName.keys()] } }, required: ['name'] } };
  if (request.contextBudget && estimatedUsage([...contextPrefix(request.messages), request.messages.at(-1)], wireDefinitions(tools)).estimatedInputTokens > request.contextBudget) available = [select];
  for (let round = 0; round < 8; round++) {
    const messages = [...request.messages, ...fitResults(request, available, exchange)];
    let reply;
    try { reply = await ask(messages, available); }
    catch (error) { if (error instanceof RangeError && records.length) return answerFrom(records); throw error; }
    const calls = reply.toolCalls ?? (reply.toolCall ? [reply.toolCall] : []);
    if (!calls.length) return request.calendarDate ? answerFrom(records) : finish(reply);
    if (available.includes(select) && calls.length === 1 && calls[0].name === select.name) {
      const choice = byName.get(calls[0].arguments.name);
      if (!choice) throw Error('Unknown Ombre tool selection');
      available = [choice, select];
      exchange.push({ role: 'assistant', content: reply.text || null, toolCall: calls[0] },
        { role: 'tool', name: select.name, toolCallId: calls[0].id, evidence: { available: choice.name } });
      continue;
    }
    exchange.push({ role: 'assistant', content: reply.text || null, toolCalls: calls });
    for (const call of calls) {
      if (records.length >= 8) return answerFrom(records);
      const target = byName.get(call.name);
      if (!target || !available.includes(target) || !call.id) throw Error('Unregistered tool call');
      const args = call.arguments;
      if (['calendar_reply','calendar_note'].includes(call.name) && calls.some(c => c.name === 'calendar_read')) {
        exchange.push({ role: 'tool', name: call.name, toolCallId: call.id, evidence: { posted: false, notice: '请先读本轮的日历回执，再落笔。' } });
        continue;
      }
      const hasVerbatim = tools.some(tool => tool.name === 'verbatim_search');
      const isMemorySearch = ['breath_search', 'breath_advanced'].includes(call.name);
      const memorySearchCount = records.filter(r => ['breath_search', 'breath_advanced'].includes(r.receipt.name)).length;
      const validVerbatimCount = records.filter(r => r.receipt.name === 'verbatim_search' && r.receipt.status !== 'error').length;
      if (isMemorySearch && memorySearchCount >= 2) {
        skippedQuotaCalls++;
        const nextAction = hasVerbatim && validVerbatimCount === 0 ? 'verbatim_search' : 'answer';
        exchange.push({
          role: 'tool', name: call.name, toolCallId: call.id,
          evidence: {
            skipped: true,
            routing: {
              status: 'insufficient',
              next_action: nextAction,
              reason: nextAction === 'verbatim_search'
                ? '记忆库检索已达本轮上限(2次)，请改用 verbatim_search 查完整旧聊天原文'
                : '记忆库检索已达本轮上限(2次)，请直接据实回复 Iris，未找到时直接说明',
              attempts: memorySearchCount
            }
          }
        });
        continue;
      }
      if (call.name === 'verbatim_search' && validVerbatimCount >= 2) {
        skippedQuotaCalls++;
        exchange.push({
          role: 'tool', name: call.name, toolCallId: call.id,
          evidence: {
            skipped: true,
            routing: {
              status: 'miss',
              next_action: 'answer',
              reason: '旧聊天检索已达本轮上限(2次)；若仍未找到，请直接说明没找到，绝不靠相似记忆补写',
              attempts: validVerbatimCount
            }
          }
        });
        continue;
      }
      if ((call.name === 'web_search' || call.name === 'web_read') &&
          records.filter(r => r.receipt.name === call.name).length >= 2) {
        skippedQuotaCalls++;
        exchange.push({
          role: 'tool', name: call.name, toolCallId: call.id,
          evidence: { skipped: true, notice: `本轮 ${call.name} 已达上限(2次)，请根据已读到的网页信息直接回复 Iris。` }
        });
        continue;
      }
      if (['breath', 'breath_search', 'breath_advanced', 'verbatim_search'].includes(call.name)) executedLookupRounds.add(round);
      const signature = JSON.stringify([target.name, canonical(args)]);
      if (signatures.has(signature) && call.name !== 'grow_status') return answerFrom(records);
      signatures.add(signature);
      let record;
      checkAborted();
      const step = records.length;
      if (!journal.claim(step, call.name)) return answerFrom(saved());
      const eventId = call.id || ('step-' + step);
      const startMeta = toolStartMeta(call.name, args);
      emittedSteps.add(step);
      emit({ type: 'tool', phase: 'start', id: eventId, name: call.name, scope: target.scope ?? 'personal', ...(startMeta && { meta: startMeta }) });
      if (Object.keys(args).some(key => !Object.hasOwn(target.parameters.properties ?? {}, key)) ||
          target.parameters.required?.some(key => !Object.hasOwn(args, key))) {
        record = { receipt: { name: call.name, scope: target.scope ?? 'personal', status: 'error' }, evidence: { error: 'invalid_arguments' } };
      } else if (call.name === 'breath' && opening && ['ok', 'empty'].includes(opening.status)) {
        record = { receipt: { ...opening, fromOpening: true }, evidence: opening.status === 'empty'
          ? { found: false } : { found: true, bucketId: opening.bucketId, excerpt: opening.excerpt } };
      } else {
        try {
          const result = await callTool(call.name, args);
          record = ['calendar', 'synthetic', 'verbatim', 'pocket', 'web', 'wake'].includes(target.scope) ? result : ombreReceipt(call.name, args, result);
        }
        catch (error) {
          if (error?.name === 'AbortError' || request.signal?.aborted) {
            emit({ type: 'tool', phase: 'done', id: eventId, name: call.name, scope: target.scope ?? 'personal', status: 'error' });
            throw error;
          }
          if (error.status === 409) {
            journal.save(step, { receipt: { name: call.name, scope: target.scope ?? 'personal', status: 'error' },
              evidence: { status: 'error', notice: '线路已切换，这次工具调用未执行。' } });
            emit({ type: 'tool', phase: 'done', id: eventId, name: call.name, scope: target.scope ?? 'personal', status: 'error' });
            throw error;
          }
          record = uncertain(call.name);
        }
      }
      // Keep the provider signature for history replay, including Gemini thought signatures.
      if (tools.some(tool => tool.name === 'verbatim_search')) {
        record.call = call;
        record.round = round;
      }
      journal.save(step, record);
      records.push(record);
      const doneMeta = toolDoneMeta(call.name, record.receipt);
      emit({ type: 'tool', phase: 'done', id: eventId, name: call.name, scope: record.receipt?.scope ?? target.scope ?? 'personal',
        status: record.receipt?.status ?? 'ok', ...(doneMeta && { meta: doneMeta }) });
      let toolEvidence = record.evidence;
      if (isMemorySearch && hasVerbatim && validVerbatimCount === 0) {
        const attempts = memorySearchCount + 1;
        if (record.receipt?.status === 'empty' || record.receipt?.status === 'error') {
          toolEvidence = {
            ...record.evidence,
            routing: {
              status: 'miss',
              next_action: 'verbatim_search',
              reason: '记忆库暂无匹配，需要改查完整旧聊天原文',
              attempts
            }
          };
        } else if (attempts >= 2) {
          toolEvidence = {
            ...record.evidence,
            routing: {
              status: 'insufficient',
              next_action: 'verbatim_search',
              reason: '记忆库检索已达上限(2次)；若要点不足或需要完整经过、情绪细节与原话，请改用 verbatim_search',
              attempts
            }
          };
        } else {
          toolEvidence = {
            ...record.evidence,
            routing: {
              status: 'hit',
              next_action: 'answer_or_verbatim_search',
              reason: '若已有要点足够请直接回答；若零碎不足或需要完整经过、情绪细节与原话(insufficient)，切到 verbatim_search',
              attempts
            }
          };
        }
      } else if (call.name === 'verbatim_search' && record.receipt?.status !== 'error') {
        const hit = record.receipt?.status === 'ok';
        const attempts = validVerbatimCount + 1;
        toolEvidence = {
          ...record.evidence,
          routing: {
            status: hit ? 'hit' : 'miss',
            next_action: hit || attempts >= 2 ? 'answer' : 'retry_verbatim_search',
            reason: hit
              ? '已取得可靠旧聊天原话；若足够请直接据实回复 Iris'
              : attempts < 2
                ? '旧聊天暂未命中，可换更贴近原话的关键词或放宽时间范围再查 1 次；若不确定则直接说明没找到'
                : '旧聊天已查询 2 次仍未找到，请直接说明没找到，绝不靠相似记忆补写',
            attempts
          }
        };
      }
      exchange.push({ role: 'tool', name: call.name, toolCallId: call.id, evidence: toolEvidence,
        search:call.name==='verbatim_search' ? args : undefined });
    }
    if (publishedText()) return finish(reply, publishedText());
    const lookupOnly = records.length > 0 && records.every(r => ['breath','breath_search','breath_advanced','verbatim_search'].includes(r.receipt.name));
    if (!request.calendarDate && lookupOnly && (executedLookupRounds.size >= 4 || skippedQuotaCalls >= 2)) {
      return answerFrom(records);
    }
  }
  return answerFrom(records);
}
