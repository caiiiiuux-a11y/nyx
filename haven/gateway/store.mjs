import { openWake } from './wake.mjs';
import { DatabaseSync } from 'node:sqlite';
import { validLocalFile } from '../room/local-file.mjs';
import { assets, models as mockModels } from '../room/catalog.mjs';
import { archiveQuery, buildModelRequest, generateMockReply } from './model.mjs';
import { combineUsage, estimatedUsage, fitHistory, ProviderContextError } from './usage.mjs';
import { createArchiveSearch } from './archive-search.mjs';
import { createEvidenceStore } from './evidence.mjs';
import { usePocket } from './pocket-tools.mjs';
import { createPocketStore } from './pocket.mjs';
import { createLabTurns, labModelRequest } from './memory-turn.mjs';
import { createWindowStore } from './windows.mjs';
import { openWindowContext } from './window-context.mjs';
import { createCalendarStore } from './calendar.mjs';
import { createPersonaStore } from './persona.mjs';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function checkedModel(model, models) {
  if (!models.includes(model)) throw new RequestError(400, '请选择当前线路提供的模型');
  return model;
}

function checkedRequestId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
    throw new RequestError(400, '请求缺少有效的发送编号');
  }
  return id;
}

function checkedDraft(input, models) {
  const text = input.text ?? '';
  const media = input.media || null;
  if (typeof text !== 'string' || text.length > 32000 || (!text.trim() && !media)) {
    throw new RequestError(400, '请输入 32000 字以内的消息或选择样例附件');
  }
  if (media !== null && !validLocalFile(media) && (typeof media !== 'string' || !Object.hasOwn(assets, media))) {
    throw new RequestError(400, '附件不可用');
  }
  const parts = input.parts;
  if (parts !== undefined && (!Array.isArray(parts) || parts.length < 2 || parts.length > 32 ||
      parts.some(part => typeof part !== 'string' || !part.trim()) || parts.join('\n\n') !== text || media || input.quote)) {
    throw new RequestError(400, '连续消息格式有误。');
  }
  let quote = null;
  if (input.quote != null) {
    const { id, who, text: excerpt } = input.quote;
    if (!Number.isSafeInteger(id) || id < 1 || !['Iris', 'Adrian'].includes(who) ||
        typeof excerpt !== 'string' || excerpt.length > 500) {
      throw new RequestError(400, '引用格式有误');
    }
    quote = { id, who, text: excerpt };
  }
  return { text, media, quote, ...(input.environment && typeof input.environment === "object" && JSON.stringify(input.environment).length <= 1024 && { environment: input.environment }), ...(input.chatBubbles === true && { chatBubbles: true }), ...(parts && { parts }), model: input.model == null ? null : checkedModel(input.model, models) };
}

function humanMessage(turn) {
  const draft = JSON.parse(turn.draft);
  return {
    id: turn.id * 2 - 1, from: 'human', text: draft.text, ts: turn.created,
    meta: { thread: turn.thread, ...(draft.environment && { environment: draft.environment }), ...(draft.parts && { parts: draft.parts }), ...(draft.chatBubbles && { chatBubbles: true, clientRequestId: turn.request_id }), ...(turn.route && { route: turn.route }), attachments: draft.media ? [typeof draft.media === 'object' ? draft.media : assets[draft.media]] : [], quote: draft.quote }
  };
}

// A confirmed hold cites its own immutable draft, including on older saved replies.
function withHoldSource(answer, human) {
  const receipt = answer.meta?.memoryTool;
  if (receipt?.name === 'hold' && receipt.status === 'ok' && receipt.bucketId &&
      receipt.sourceMessageId === human.id && !answer.meta.sourceRefs?.length) {
    answer.meta.sourceRefs = [{
      thread: human.meta.thread, messageId: human.id, start: 0, end: human.text.length, excerpt: human.text
    }];
  }
  return answer;
}

function messagesFromTurn(turn) {
  const human = humanMessage(turn);
  if (turn.answer && JSON.parse(turn.draft).wake) return [JSON.parse(turn.answer)];
  const messages = [human];
  if (turn.answer) messages.push(withHoldSource(JSON.parse(turn.answer), human));
  return messages;
}

// The local preview has one private room. Each turn owns two stable message IDs.
// A committed turn without an answer survives an interrupted process.
export function openStore(filename, { complete = generateMockReply, embedder, memoryLab, models = mockModels, modelsForRoute,
  provider = 'mock', supportsWindowKey = false, archiveRecall = true, unifiedRecall, resumePendingOnRead = true, enableCalendar = false, wakeOptions } = {}) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY, request_id TEXT UNIQUE NOT NULL,
      draft TEXT NOT NULL, model TEXT NOT NULL, created TEXT NOT NULL, answer TEXT
    );
    CREATE TABLE IF NOT EXISTS regenerations (
      request_id TEXT PRIMARY KEY, message_id INTEGER NOT NULL, model TEXT, answer TEXT NOT NULL
    );
  `);
  const defaultRoute = modelsForRoute ? 'mock' : null;
  const persona = createPersonaStore(db, transaction, RequestError);
  if (modelsForRoute) db.exec(`CREATE TABLE IF NOT EXISTS opening_memory_receipts (
    thread TEXT PRIMARY KEY, turn_id INTEGER NOT NULL, route TEXT NOT NULL, receipt TEXT
  );
  CREATE TABLE IF NOT EXISTS ombre_tool_receipts (
    turn_id INTEGER NOT NULL, route TEXT NOT NULL, step INTEGER NOT NULL, name TEXT NOT NULL, receipt TEXT,
    PRIMARY KEY(turn_id,route,step)
  )`);
  const availableModels = route => modelsForRoute ? modelsForRoute(route) : models;
  const windows = createWindowStore(db, { models, messagesFromTurn, transaction, RequestError, provider, supportsWindowKey, defaultRoute, enableCalendar });
  const calendar = enableCalendar ? createCalendarStore(db, { transaction, windows, RequestError }) : null;
  const context = openWindowContext(db, {windows, RequestError, complete, transaction});
  transaction(() => {
    const turnColumns = new Set(db.prepare('PRAGMA table_info(turns)').all().map(row => row.name));
    if (!turnColumns.has('stopped')) db.exec('ALTER TABLE turns ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0');
    if (!turnColumns.has('context_snapshot')) db.exec('ALTER TABLE turns ADD COLUMN context_snapshot INTEGER');
    const columns = new Set(db.prepare('PRAGMA table_info(regenerations)').all().map(row => row.name));
    if (!columns.has('context_snapshot')) db.exec('ALTER TABLE regenerations ADD COLUMN context_snapshot INTEGER');
    if (!columns.has('cache_mode')) db.exec('ALTER TABLE regenerations ADD COLUMN cache_mode TEXT');
    if (!columns.has('selected_model')) db.exec('ALTER TABLE regenerations ADD COLUMN selected_model TEXT');
    if (!columns.has('route')) db.exec('ALTER TABLE regenerations ADD COLUMN route TEXT');
    if (modelsForRoute) {
      db.exec(`UPDATE regenerations SET route=CASE WHEN COALESCE(selected_model, model)='iris-demo-a' THEN 'mock' ELSE 'gemini' END
        WHERE route IS NULL`);
    }
  });
  const turnById = id => db.prepare('SELECT * FROM turns WHERE id=?').get(id);
  let queue = Promise.resolve();
  let jobs = 0;
  const activeSends = new Map();
  function inRoomOrder(work) {
    jobs++;
    const job = queue.then(work).finally(() => { jobs--; });
    queue = job.catch(() => {});
    return job;
  }

  function transaction(work) {
    if (db.isTransaction) return work(); // Calendar writes may share an outer wake transaction.
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function readMessage(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new RequestError(400, '消息编号无效');
    const row = turnById(Math.ceil(id / 2));
    return row && messagesFromTurn(row).find(message => message.id === id);
  }

  function readArchiveSource({ messageId, thread: selected }) {
    const { id: thread } = windows.get(selected);
    const message = readMessage(messageId);
    if (message?.meta.thread !== thread) throw new RequestError(404, '找不到这条消息');
    const turn = Math.ceil(messageId / 2);
    const previous = db.prepare('SELECT * FROM turns WHERE thread=? AND id<? ORDER BY id DESC LIMIT 2').all(thread, turn).reverse();
    const next = db.prepare('SELECT * FROM turns WHERE thread=? AND id>=? ORDER BY id LIMIT 3').all(thread, turn);
    const neighbors = [...previous, ...next].flatMap(messagesFromTurn);
    const index = neighbors.findIndex(entry => entry.id === messageId);
    const context = neighbors.slice(Math.max(0, index - 2), index + 3);
    return { thread, message, context };
  }

  const sources = createEvidenceStore(db, { readMessage, transaction, invalid: text => new RequestError(400, text) });
  function evidence(input) {
    const { id: thread } = windows.get(input.thread);
    const result = sources.evidence(input);
    return { ...result, sources: result.sources.filter(source => source.thread === thread) };
  }
  function bindEvidence(input) {
    const { id: thread } = windows.get(input.thread);
    if (Array.isArray(input.messageIds) && input.messageIds.some(id => readMessage(id)?.meta.thread !== thread)) {
      throw new RequestError(400, '请选择当前窗口中的来源消息');
    }
    sources.bind(input);
    return evidence(input);
  }
  const executeLabTool = memoryLab && createLabTurns(db, memoryLab);
  function ordinaryMessages(turns, beforeId) {
    return turns.filter(row => archiveQuery(JSON.parse(row.draft).text) === null)
      .flatMap(messagesFromTurn).filter(message => message.id < beforeId);
  }
  const archiveIndex = archiveRecall && createArchiveSearch(db, {
    embedder,
    readMessages(thread, beforeId) {
      const rows = db.prepare('SELECT * FROM turns WHERE thread=? AND id <= ? ORDER BY id').all(thread, Math.floor(beforeId / 2));
      return ordinaryMessages(rows, beforeId);
    },
    readRelatedMessages(beforeId, excludedThread, route) {
      const through = Math.floor(beforeId / 2);
      let query = 'SELECT * FROM turns WHERE answer IS NOT NULL AND id<=?';
      if (calendar) query += ' AND thread NOT IN (SELECT thread FROM calendar_bound_windows)';
      const params = [through];
      if (route) {
        query += " AND route=? AND COALESCE(json_extract(answer,'$.meta.route'),json_extract(answer,'$.meta.provider'),route)=?";
        params.push(route, route);
      }
      if (excludedThread) { query += ' AND thread!=?'; params.push(excludedThread); }
      const rows = db.prepare(query + ' ORDER BY id').all(...params);
      // Recalled quotations already have their own source; don't index the model echoing them again.
      return ordinaryMessages(rows, beforeId).filter(message => !(message.from === 'ai' && message.meta?.automaticRecall &&
        message.meta.sourceRefs?.some(source => source.excerpt?.trim() && message.text.includes(source.excerpt))));
    }
  });

  function searchArchive({ query, limit = 3, thread: selected }, beforeId = Number.MAX_SAFE_INTEGER) {
    if (!archiveIndex) throw new RequestError(404, '这个试聊库没有开启旧聊天检索');
    const { id: thread } = windows.get(selected);
    if (typeof query !== 'string' || !query.trim() || query.length > 1000) {
      throw new RequestError(400, '请输入 1 至 1000 字的旧聊天线索');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5) throw new RequestError(400, '搜索结果数量需为 1 至 5');
    return archiveIndex.search({ query: query.trim(), limit, thread, beforeId });
  }

  async function openingMemory(turn, route, regenerating, surface) {
    const saved = db.prepare('SELECT * FROM opening_memory_receipts WHERE thread=?').get(turn.thread);
    const base = { name: 'breath', scope: 'personal' };
    if (saved) {
      if (saved.turn_id !== turn.id || saved.route !== route) return null;
      return saved.receipt ? JSON.parse(saved.receipt) : { ...base, status: 'uncertain' };
    }
    if (regenerating || turn.route !== route) return null;
    const claimed = db.prepare(`INSERT OR IGNORE INTO opening_memory_receipts(thread,turn_id,route)
      SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM turns WHERE thread=? AND id<?)`)
      .run(turn.thread, turn.id, route, turn.thread, turn.id);
    if (!claimed.changes) return null;
    let receipt;
    try {
      const hit = await surface();
      receipt = hit ? { ...base, status: 'ok', bucketId: hit.bucketId, excerpt: hit.excerpt } : { ...base, status: 'empty' };
    } catch { receipt = { ...base, status: 'error' }; }
    db.prepare('UPDATE opening_memory_receipts SET receipt=? WHERE thread=? AND turn_id=?')
      .run(JSON.stringify(receipt), turn.thread, turn.id);
    return receipt;
  }

  async function makeAnswer(turn, model, onText, previousAnswer, prefs = { contextBudget: turn.context_budget, cacheMode: turn.cache_mode }, onEvent, signal) {
    const thread = turn.thread;
    const route = modelsForRoute ? prefs.route ?? turn.route : null;
    const human = humanMessage(turn);
    const page = calendar?.binding(thread);
    let archive;
    let request;
    if (executeLabTool) {
      request = { ...labModelRequest(model, human), ...prefs, thread };
      request.messages = fitHistory(request.messages, prefs.contextBudget, request.tools);
    } else {
      const windowContext = context.load(turn.context_snapshot);
      const prior = windows.recent(thread, turn.id, prefs.contextBudget, route, windowContext.through);
      // Older live versions allowed quoting messages written on another route.
      // Preserve the saved transcript; omit those quotations from outgoing context.
      if (route) {
        for (const message of [...prior, human]) {
          const quote = message.meta.quote;
          if (!quote) continue;
          const original = readMessage(quote.id);
          if ((original?.meta.route ?? original?.meta.provider) !== route) message.meta.quote = null;
        }
      }
      request = buildModelRequest({ model, messages: [...prior, human], thread, ...prefs, windowContext,
        personaText: persona.read(turn.persona_version).instructions });
      if (wake && !page) {
        const actions = wake.context(thread, {beforeTurnId:turn.id}).recentActions;
        if (actions?.length) {
          request.messages.at(-1).content += '\n\n[小屋行动记录，非 Iris 发言]\n' + JSON.stringify(actions);
          request.messages = fitHistory(request.messages, prefs.contextBudget);
        }
      }
      const unified = unifiedRecall?.(route, model);
      if (unified) {
        const count = Math.max(0, request.messages.length - (windowContext.summary ? 4 : 2));
        request.historyContext = { timezone: human.meta.environment?.zone || Intl.DateTimeFormat().resolvedOptions().timeZone,
          beforeId: human.id,
          excludeIds: [...(count ? prior.slice(-count).map(m => m.id) : []), human.id, human.id+1] };
      }
      const query = archiveIndex ? archiveQuery(human.text) : null;
      if (query !== null && !route) {
        archive = query.length > 0 && query.length <= 1000
          ? await searchArchive({ query, thread }, human.id)
          : { hits: [], notice: '试试「查旧聊天：当时你想找的事情」。线索最多 1000 字。' };
      } else if (!unified && !page && archiveIndex && human.text.trim() && route !== 'mock') {
        const included = request.messages.length - (windowContext.summary ? 4 : 2);
        const excludeCurrentThread = prefs.contextBudget === 0 && !windowContext.summary;
        const excludeMessageIds = excludeCurrentThread ? [] : prior.slice(Math.max(0,prior.length - included)).map(message => message.id);
        const related = await archiveIndex.searchRelated({ query: query || human.text, thread, route, explicit: query !== null,
          beforeId: human.id, excludeMessageIds, excludeCurrentThread });
        if (related.hits.length || (route && !related.skipped)) archive = related;
      }
      if (archive) request.archive = archive;
    }
    if (modelsForRoute) request.route = prefs.route ?? turn.route;
    if (page?.day) request.calendarDate = page.day;
    if (page?.kind === 'storybook') request.storybook = true;
    const options = { regenerating: Boolean(previousAnswer), previousText: previousAnswer?.text, onText, onEvent, signal };
    if (modelsForRoute) {
      if (calendar) options.postCalendar = args => calendar.post(args, { boundDate: page?.day, route, thread, turnId: turn.id });
      if (calendar) options.writeCalendarNote = args => calendar.note(args, { boundDate: page?.day, route, operation: 'chat:' + turn.id });
      if (wake && !page) options.scheduleWake = args => wake.scheduleSelf(thread, args);
      options.openingMemory = surface => openingMemory(turn, route, options.regenerating, surface);
      options.usePocket = (name, args) => usePocket(pocket, name, args, human);
      options.toolJournal = {
        read: () => db.prepare('SELECT name,receipt FROM ombre_tool_receipts WHERE turn_id=? AND route=? ORDER BY step')
          .all(turn.id, route).map(row => ({ name: row.name, receipt: row.receipt && JSON.parse(row.receipt) })),
        claim: (step, name) => db.prepare('INSERT OR IGNORE INTO ombre_tool_receipts(turn_id,route,step,name) VALUES(?,?,?,?)')
          .run(turn.id, route, step, name).changes === 1,
        save: (step, record) => db.prepare('UPDATE ombre_tool_receipts SET receipt=? WHERE turn_id=? AND route=? AND step=?')
          .run(JSON.stringify(record), turn.id, route, step)
      };
      options.checkWindow = () => {
        if (windows.get(thread).route !== route) throw new RequestError(409, '本窗口的线路已经改变。');
      };
    }
    let result;
    let usage;
    let memoryTool;
    let memorySources;
    try {
      const started = performance.now();
      result = await complete(request, options);
      usage = result?.usage ?? estimatedUsage(request.messages, request.tools, result);
      memoryTool = result?.memoryTool;
      if (executeLabTool && result?.toolCall) {
        const call = result.toolCall;
        const receipt = await executeLabTool(turn.id, human, call);
        memoryTool = { name: call.name, status: receipt.status, sourceMessageId: human.id };
        if (receipt.bucketId) {
          memoryTool.bucketId = receipt.bucketId;
          if (call.name === 'hold') bindEvidence({ memoryId: receipt.bucketId, messageIds: [human.id], thread });
          // A confirmed receipt from the room's shared memory may cite a saved source
          // from an older window. Only these frozen excerpts accompany the reply.
          else memorySources = sources.evidence({ memoryId: receipt.bucketId }).sources
            .filter(source => source.id < human.id)
            .map(source => ({ thread: source.thread, messageId: source.id, start: 0,
              end: source.text.length, excerpt: source.text }));
        }
        const messages = fitHistory([...request.messages,
          { role: 'assistant', toolCall: call },
          { role: 'tool', name: call.name, content: JSON.stringify(receipt) }
        ], prefs.contextBudget);
        const beforeSecondMs = performance.now() - started;
        result = await complete({ ...request, messages, tools: [] }, options);
        usage = combineUsage(usage, result?.usage ?? estimatedUsage(messages, [], result), beforeSecondMs);
      }
      if (result?.toolCall || typeof result?.text !== 'string') throw new Error('Invalid completion');
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted || error instanceof RangeError || error instanceof RequestError) throw error;
      throw new RequestError(503, '消息已保存，当前模型暂时无法完成回复，请重试');
    }
    const archiveHits = result.archiveHits ?? archive?.hits;
    return {
      id: turn.id * 2, from: 'ai', text: result.text,
      ts: previousAnswer?.ts ?? new Date().toISOString(),
      meta: {
        ...(human.meta.chatBubbles && { chatBubbles: true }),
        speaker: 'Adrian', provider: result.provider ?? provider, model, thread, fallback: false, attachments: [],
        ...(!executeLabTool && { personaId: 'adrian', personaVersion: turn.persona_version }),
        ...(request.route && { route: request.route }),
        ...(result.reportedModel && { reportedModel: result.reportedModel }),
        usage,
        ...(memoryTool && { memoryTool }),
        ...(result.memoryTools?.length && { memoryTools: result.memoryTools }),
        ...(result.openingMemory && { openingMemory: result.openingMemory }),
        ...(memorySources?.length && { sourceRefs: memorySources }),
        ...(archiveHits?.length && { archiveMode: archive.mode, automaticRecall: Boolean(archive.automatic) }),
        ...(archiveHits?.length && { sourceRefs: archiveHits.map(({ thread, messageId, start, end, text, from }) => ({
          thread, messageId, start, end, excerpt: text, ...(from && { from })
        })) })
      }
    };
  }

  async function finishPending(thread, throughId, onText, onEvent, signal) {
    // An explicit-only provider retries just the selected turn, even after a route change.
    const idCondition = resumePendingOnRead ? 'id <= ? AND stopped=0' : 'id = ?';
    const pending = db.prepare('SELECT * FROM turns WHERE thread=? AND answer IS NULL AND budget_blocked=0 AND ' + idCondition + ' ORDER BY id');
    const save = db.prepare('UPDATE turns SET answer=?, stopped=0 WHERE id=? AND answer IS NULL');
    for (const turn of pending.all(thread, throughId)) {
      try {
        const current = turn.id === throughId;
        const answer = await makeAnswer(turn, turn.model, current ? onText : undefined, undefined, undefined, current ? onEvent : undefined, current ? signal : undefined);
        transaction(() => {
          if (save.run(JSON.stringify(answer), turn.id).changes) windows.recordAnswer(thread, turn.id);
        });
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) {
          db.prepare('UPDATE turns SET stopped=1 WHERE id=? AND answer IS NULL').run(turn.id);
          throw error;
        }
        if (!(error instanceof RangeError)) throw error;
        const reason = error instanceof ProviderContextError ? 2 : 1;
        db.prepare('UPDATE turns SET budget_blocked=? WHERE id=?').run(reason, turn.id);
        if (turn.id === throughId) throw budgetError(reason);
      }
    }
  }

  function budgetError(reason = 1) {
    return new RequestError(413, reason === 2 ? new ProviderContextError().message :
      '完整角色档案、消息和必要上下文超出了当前上下文预算，请缩短消息或提高预算后重试');
  }
  async function history({ since = 0, limit, thread: selected } = {}) {
    const window = windows.get(selected);
    const thread = window.id;
    // Recover a turn interrupted by a restart. While a send is running, return the
    // already committed user message immediately instead of waiting for the provider.
    if (resumePendingOnRead && !jobs && db.prepare('SELECT 1 FROM turns WHERE thread=? AND answer IS NULL AND budget_blocked=0 AND stopped=0 LIMIT 1').get(thread)) {
      try { await inRoomOrder(() => finishPending(thread, Number.MAX_SAFE_INTEGER)); }
      catch (error) {
        if (!(error instanceof RequestError) || error.status !== 503) throw error;
      }
    }
    let query = 'SELECT * FROM turns WHERE thread=? AND id >= ? ORDER BY id';
    const params = [thread, Math.floor(since / 2) + 1];
    if (limit != null) {
      query += ' LIMIT ?';
      params.push(Math.ceil(limit / 2) + 1);
    }
    const messages = db.prepare(query).all(...params).flatMap(turn => {
      const entries = messagesFromTurn(turn);
      if (!resumePendingOnRead && !turn.answer) {
        // Reuse exactly the original payload when a user retries after reopening the page.
        // Show committed tool receipts even when the provider has not finished its reply.
        const receipts = modelsForRoute ? db.prepare('SELECT receipt FROM ombre_tool_receipts WHERE turn_id=? AND route=? AND receipt IS NOT NULL ORDER BY step')
          .all(turn.id,turn.route).map(row=>JSON.parse(row.receipt).receipt).filter(r=>r && !r.fromOpening) : [];
        if (receipts.length) entries[0].meta.memoryTools = receipts;
        entries[0].meta.replyInProgress = activeSends.has(turn.id);
        entries[0].meta.retryRequestId = turn.request_id;
        entries[0].meta.retryModel = JSON.parse(turn.draft).model;
        if (turn.route) entries[0].meta.retryRoute = turn.route;
        if (turn.stopped) entries[0].meta.stoppedByUser = true;
      }
      return entries;
    }).filter(m => m.id > since);
    return { messages: limit == null ? messages : messages.slice(0, limit), thread, model: window.model,
      ...(window.route && { route: window.route }), models: availableModels(window.route),
      contextBudget: window.contextBudget, cacheMode: window.cacheMode,
      cacheCapabilities: { windowKey: supportsWindowKey && window.route !== 'mock' }, defaultWindowKey: windows.defaultWindowKey(window.route),
      usage: windows.latestUsage(thread) };
  }

  async function send(input, onText, onEvent, signal) {
    const window = windows.get(input.thread);
    const key = checkedRequestId(input.requestId);
    if (modelsForRoute && input.route !== undefined && input.route !== window.route) throw new RequestError(409, '本窗口的线路已经改变');
    const draft = checkedDraft(input, availableModels(window.route));
    const encoded = JSON.stringify(draft);
    const id = transaction(() => {
      const existing = db.prepare('SELECT id,thread,route,draft,budget_blocked,stopped,persona_version,context_snapshot FROM turns WHERE request_id=?').get(key);
      if (existing) {
        if (existing.thread !== window.id || existing.draft !== encoded || (modelsForRoute && existing.route !== window.route)) {
          throw new RequestError(409, '发送编号已用于不同的消息或线路');
        }
        if (!existing.budget_blocked) {
          if (existing.stopped) db.prepare('UPDATE turns SET stopped=0 WHERE id=?').run(existing.id);
          return existing.id;
        }
      }
      if (draft.quote) {
        const source = readMessage(draft.quote.id);
        if (source?.meta.thread !== window.id) throw new RequestError(400, '请选择当前窗口中的引用');
        if (modelsForRoute && (source.meta.route ?? source.meta.provider) !== window.route) {
          throw new RequestError(409, '引用这条消息前，请切回它原来的线路。');
        }
      }
      const now = new Date().toISOString();
      const model = draft.model ?? window.model;
      const human = humanMessage({ id: 1, thread: window.id, draft: encoded, created: now });
      const pinnedPersona = persona.read(existing?.persona_version);
      const snapshotId = existing ? existing.context_snapshot : context.pin(window);
      try {
        buildModelRequest({ model, messages: [human], thread: window.id, contextBudget: window.contextBudget,
          cacheMode: window.cacheMode, personaText: executeLabTool ? '' : pinnedPersona.instructions, windowContext: context.load(snapshotId) });
      } catch (error) {
        if (error instanceof RangeError) throw budgetError();
        throw error;
      }
      if (existing) {
        db.prepare('UPDATE turns SET budget_blocked=0,stopped=0,context_budget=? WHERE id=?')
          .run(window.contextBudget, existing.id);
        return existing.id;
      }
      windows.recordTurn(window, draft, now);
      const result = db.prepare('INSERT INTO turns(thread,request_id,draft,model,created,context_budget,cache_mode,route,persona_version,context_snapshot) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(window.id, key, encoded, model, now, window.contextBudget, windows.requestCacheMode(window), window.route ?? null, pinnedPersona.version,snapshotId);
      return Number(result.lastInsertRowid);
    });
    // Commit the human message before invoking the adapter, including on the first attempt.
    activeSends.set(id, (activeSends.get(id) ?? 0) + 1);
    try {
      await inRoomOrder(() => finishPending(window.id, id, onText, onEvent, signal));
    } finally {
      const remaining = activeSends.get(id) - 1;
      if (remaining) activeSends.set(id, remaining);
      else activeSends.delete(id);
    }
    const turn = turnById(id);
    if (turn.budget_blocked) throw budgetError(turn.budget_blocked);
    return { messages: messagesFromTurn(turn) };
  }

  async function regenerate(input, onText, onEvent, signal) {
    const window = windows.get(input.thread);
    const key = checkedRequestId(input.requestId);
    const { id } = input;
    if (!Number.isSafeInteger(id) || id < 2 || id % 2) throw new RequestError(400, '请选择 Adrian 的回复');
    if (modelsForRoute && input.route !== undefined && input.route !== window.route) throw new RequestError(409, '本窗口的线路已经改变');
    const model = input.model == null ? null : checkedModel(input.model, availableModels(window.route));
    const selected = model ?? window.model;
    const cacheMode = windows.requestCacheMode(window);
    return inRoomOrder(async () => {
      const turn = turnById(id / 2);
      if (!turn || turn.thread !== window.id) throw new RequestError(404, '找不到这条回复');
      if (JSON.parse(turn.draft).wake) throw new RequestError(409, '主动留言不能重新生成。');
      if (modelsForRoute && turn.route !== window.route) throw new RequestError(409, '重新生成前，请切回这条消息原来的线路。');
      const old = db.prepare('SELECT * FROM regenerations WHERE request_id=?').get(key);
      if (old) {
        if (old.message_id !== id || old.model !== model || (modelsForRoute && old.route !== window.route)) {
          throw new RequestError(409, '重试编号已用于不同的回复或线路');
        }
        if (old.answer) return { message: withHoldSource(JSON.parse(old.answer), humanMessage(turn)) };
      }
      await finishPending(window.id, turn.id);
      const prior = turnById(turn.id);
      if (prior.budget_blocked) throw budgetError(prior.budget_blocked);
      // A failed upstream call can be retried after restart or after settings change.
      const version = old?.persona_version ?? transaction(() => {
        const current = persona.read().version;
        db.prepare(`INSERT INTO regenerations(request_id,message_id,model,selected_model,cache_mode,route,answer,persona_version,context_snapshot)
          VALUES(?,?,?,?,?,?,'',?,?)`).run(key, id, model, selected, cacheMode, window.route ?? null, current,context.pin(window,turn.id));
        return current;
      });
      let answer;
      try {
        const pinned = db.prepare('SELECT context_snapshot FROM regenerations WHERE request_id=?').get(key);
        answer = await makeAnswer({ ...prior, persona_version: version, context_snapshot:pinned.context_snapshot }, old?.selected_model ?? selected, onText, JSON.parse(prior.answer),
          { contextBudget: window.contextBudget, cacheMode: old?.cache_mode ?? cacheMode, route: old?.route ?? window.route }, onEvent, signal);
      } catch (error) {
        if (error instanceof RangeError) throw budgetError(error instanceof ProviderContextError ? 2 : 1);
        throw error;
      }
      const encoded = JSON.stringify(answer);
      transaction(() => {
        db.prepare('UPDATE turns SET answer=? WHERE id=?').run(encoded, turn.id);
        db.prepare('UPDATE regenerations SET answer=? WHERE request_id=?').run(encoded, key);
        windows.recordAnswer(window.id, turn.id);
      });
      return { message: withHoldSource(answer, humanMessage(turn)) };
    });
  }

  function selectModel(input) {
    const window = windows.get(input.thread);
    const route = modelsForRoute ? (input.route ?? window.route) : null;
    const page = calendar?.binding(window.id);
    if (page && page.route !== route) throw new RequestError(409, '这本手账使用已连接的线路。');
    const model = checkedModel(input.model, availableModels(route));
    db.prepare('UPDATE chat_windows SET model=?,route=? WHERE id=?').run(model, route, window.id);
    return { model, ...(route && { route }) };
  }
  const pocket = createPocketStore(db, RequestError);
  const wake = wakeOptions && openWake({
    db, isBusy: () => jobs > 0, allowSchedule: wakeOptions.allowSchedule,
    async decide({thread, context, manual, signal, expectedRoute, expectedModel}) {
      const window = windows.get(thread);
      const {route, model} = window;
      if (route !== expectedRoute || model !== expectedModel) throw new RequestError(409,"唤醒线路或模型已切换");
      const last = db.prepare(`SELECT id,draft,answer FROM turns WHERE thread=? AND route=? AND answer IS NOT NULL
        AND json_extract(draft,'$.wake') IS NULL ORDER BY id DESC LIMIT 1`).get(thread, route);
      const local = last && JSON.parse(last.draft);
      const card = { ...context, manual, localTime:new Intl.DateTimeFormat('sv-SE', { timeZone:'Asia/Singapore',dateStyle:'short',timeStyle:'short' }).format(new Date(context.now)), timezone:'Asia/Singapore',calendarAvailable:wakeOptions.calendarAllowed(thread),
        latestTopic:last ? {id:last.id*2,iris:local.text.slice(0,120),adrian:JSON.parse(last.answer).text.slice(0,120)} : null };
      if (wakeOptions.pocketAllowed(thread)) {
        card.forLater = pocket.pending().filter(n => !n.source || (n.source.thread === thread &&
          readMessage(n.source.id)?.meta.route === route)).slice(0,2).map(n => ({id:n.id,text:n.text.slice(0,100)}));
      }
      const decision = await wakeOptions.decideWake({thread,card,persona:persona.read(),route,model,signal,
        chatBubbles:local?.chatBubbles,cacheMode:windows.requestCacheMode(window)});
      return { ...decision, source:{route, model, topicId:card.latestTopic?.id,
        pocketIds:card.forLater?.map(note => note.id)} };
    },
    publish({thread,action,text,runId}) {
      const {route,model} = windows.get(thread);
      if (action === 'message') {
        const ts = new Date().toISOString();
        const turnId = Number(db.prepare('INSERT INTO turns(thread,request_id,draft,model,created,route,persona_version) VALUES(?,?,?,?,?,?,?)')
          .run(thread,'wake:'+runId,'{"text":"","wake":true}',model,ts,route,persona.read().version).lastInsertRowid);
        const id = turnId*2;
        const answer = {id,from:'ai',text,ts,meta:{wake:true,speaker:'Adrian',provider,route,model,thread,attachments:[]}};
        db.prepare('UPDATE turns SET answer=? WHERE id=?').run(JSON.stringify(answer),turnId);
        windows.recordAnswer(thread,turnId);
        return {id,href:'/chat/?thread='+encodeURIComponent(thread)};
      }
      if (!calendar || !wakeOptions.calendarAllowed(thread)) throw new RequestError(409,'当前线路未开启日历。');
      const date = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Singapore'}).format(new Date());
      const source = {route,thread,operation:'wake:'+runId,turnId:-runId};
      const note = action === 'note';
      const {receipt} = (note ? calendar.note : calendar.post)({date,text},source);
      if (receipt.status !== 'ok') throw new RequestError(400,'日历未能保存这次行动。');
      return {id:receipt.noteId ?? -runId,date,...(note && {excerpt:receipt.output.slice(0,200)}),
        href:'/diary/?date='+date+'&fromThread='+encodeURIComponent(thread)+(note?'#signed-note-'+receipt.noteId:'&view=day#star-heading')};
    }
  });
  return {
    wake, calendar,
    persona,
    pocket: { ...pocket, create(input) {
      if (input.source != null) {
        const source = readMessage(input.source.id);
        if (!source || source.meta.thread !== (input.source.thread ?? 'window') || source.ts !== input.source.ts ||
            source.from !== input.source.from) throw new RequestError(400, '找不到纸条的原消息');
      }
      return pocket.create(input);
    } },
    listWindows: windows.list, windowModel: thread => windows.get(thread).model,
    windowRoute: thread => windows.get(thread).route, createWindow: windows.create,
    configureContext: windows.configure,
    instructions: context.cards, changeInstruction: context.changeCard, summary: context.summaryState,
    changeSummary: input => inRoomOrder(() => context.updateSummary(input)),
    contextPreview(thread) {
      const window = windows.get(thread);
      const budget = window.contextBudget;
      const windowContext = context.snapshot(window);
      const history = windows.recent(window.id, Number.MAX_SAFE_INTEGER, budget, window.route, windowContext.through);
      const human = { from: 'human', text: '', meta: { chatBubbles: true } };
      const options = { model: window.model, personaText: persona.read().instructions, windowContext };
      const base = executeLabTool ? labModelRequest(window.model, human) :
        buildModelRequest({ ...options, messages: [human], contextBudget: 0 });
      const baseTokens = estimatedUsage(base.messages, base.tools).estimatedInputTokens;
      const fits = !budget || baseTokens <= budget;
      const preview = fits && !executeLabTool
        ? buildModelRequest({ ...options, messages: [...history, human], contextBudget: budget })
        : base;
      const total = estimatedUsage(preview.messages, preview.tools).estimatedInputTokens;
      const usage = history.findLast(message => message.meta?.usage)?.meta.usage;
      return { budget, baseTokens, historyTokens: total - baseTokens, fits,
        rounds: preview.messages.filter(message => message.role === 'assistant').length - (windowContext.summary && !executeLabTool ? 1 : 0),
        lastInput: Number.isSafeInteger(usage?.inputTokens) ? usage.inputTokens : null,
        lastCalls: usage?.calls ?? null };
    },
    setDefaultWindowKey: windows.setDefaultWindowKey,
    defaultWindowKey: thread => windows.defaultWindowKey(modelsForRoute ? windows.get(thread).route : null),
    history, send, regenerate, selectModel, searchArchive: input => inRoomOrder(() => searchArchive(input)),
    readArchiveSource, bindEvidence, evidence, close: () => db.close()
  };
}
