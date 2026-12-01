const minute = 60_000;
const hour = 60 * minute;
const minIntervalMinutes = 30;
const minSelfAlarmMinutes = 5;
const maxSelfAlarmDays = 7;
const dailyRuns = 4;
const perRunCalls = 1;
const maxFailures = 3;
const runTimeout = 2 * minute;
const dueGrace = 2 * minute;
const defaultSettings = { enabled: false, intervalHours: 4, quietStart: '23:00', quietEnd: '08:00', autoInterval: true };
const actions = new Set(['message', 'note', 'diary', 'quiet']);

export const wakeScheduleTool = {
  name: 'wake_schedule',
  scope: 'wake',
  description: '在聊天中为自己定一个下次主动醒来的小闹钟（或取消已有闹钟）。当 Iris 提到过一会儿回来、睡觉、考试、吃饭，或你想稍后主动来关心她时调用。可给带时区的绝对时间 at，或给距今多少分钟 minutes，并写一句简短的 note 提醒自己醒来后要做什么。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      at: { type: 'string', description: '下次醒来的绝对时间，须带时区，例如 2026-12-01T21:30:00+08:00。与 minutes 二选一。' },
      minutes: { type: 'integer', minimum: 5, maximum: 10080, description: '距现在多少分钟后醒来（5 到 10080 分钟）。与 at 二选一。' },
      note: { type: 'string', maxLength: 160, description: '写给自己醒来时看的简短小备忘，例如「问金金考完试顺不顺利」。' },
      cancel: { type: 'boolean', description: '设为 true 可取消当前已经约好的小闹钟。' }
    }
  }
};
const localClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function localParts(time) {
  const { year, month, day, hour, minute } = Object.fromEntries(localClock.formatToParts(time)
    .map(({ type, value }) => [type, value]));
  return { day: [year, month, day].join('-'), clock: [hour, minute].join(':') };
}

function wakeError(status, message) {
  return Object.assign(new Error(message), { status });
}

function validTime(value) {
  return typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
    Number.isFinite(Date.parse(value));
}

function quietHours(settings, time) {
  const { quietStart, quietEnd } = settings;
  const { clock } = localParts(time);
  return quietStart < quietEnd ? clock >= quietStart && clock < quietEnd
    : quietStart > quietEnd && (clock >= quietStart || clock < quietEnd);
}

const toIso = time => time == null ? null : new Date(time).toISOString();

function historyEntry(row) {
  return {
    id: row.id, trigger: row.trigger, status: row.status, action: row.action,
    reason: row.reason, createdAt: toIso(row.started), finishedAt: toIso(row.finished),
    usage: JSON.parse(row.usage), result: JSON.parse(row.result), source: JSON.parse(row.source)
  };
}

function sourceRecord(source, window) {
  const validId = value => (Number.isSafeInteger(value) && value > 0) ||
    (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value));
  return {
    route: window.route, model: window.model,
    ...(Number.isSafeInteger(source?.topicId) && source.topicId > 0 && { topicId: source.topicId }),
    ...(Array.isArray(source?.pocketIds) && { pocketIds: source.pocketIds.filter(validId).slice(0, 2) })
  };
}

function normalizeDecision(decision) {
  if (!decision || !actions.has(decision.action) ||
      (decision.action !== 'quiet' && (typeof decision.text !== 'string' ||
        !decision.text.trim() || decision.text.length > 1200)) ||
      (decision.nextWakeAt != null && !validTime(decision.nextWakeAt)) ||
      (decision.waitForUser != null && typeof decision.waitForUser !== 'boolean') ||
      (decision.waitForUser && decision.nextWakeAt != null)) {
    throw new Error('Invalid wake decision');
  }
  const { usage } = decision;
  if (usage?.calls != null && (!Number.isSafeInteger(usage.calls) || usage.calls < 0 || usage.calls > perRunCalls)) {
    throw new Error('Wake call limit exceeded');
  }
  return {
    ...decision,
    text: decision.text?.trim(),
    reason: typeof decision.reason === 'string' ? decision.reason.slice(0, 300) : null
  };
}

export function openWake({ db, decide, publish, now = Date.now, allowSchedule = true, isBusy = () => false }) {
  let oneShot = null;
  const scheduleAllowed = thread => typeof allowSchedule === 'function'
    ? Boolean(allowSchedule(thread)) : Boolean(allowSchedule);
  db.exec(`
    CREATE TABLE IF NOT EXISTS wake_settings (
      thread TEXT NOT NULL, route TEXT NOT NULL, enabled INTEGER NOT NULL,
      interval_hours REAL NOT NULL, quiet_start TEXT NOT NULL, quiet_end TEXT NOT NULL,
      next_at INTEGER, next_source TEXT, wait_turn INTEGER, failures INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread, route)
    );
    CREATE TABLE IF NOT EXISTS wake_runs (
      id INTEGER PRIMARY KEY, thread TEXT NOT NULL, route TEXT NOT NULL, trigger TEXT NOT NULL,
      status TEXT NOT NULL, action TEXT, reason TEXT, started INTEGER NOT NULL,
      finished INTEGER, day TEXT NOT NULL, human_id INTEGER,
      usage TEXT, result TEXT, excerpt TEXT, source TEXT
    );
    CREATE INDEX IF NOT EXISTS wake_runs_window ON wake_runs(thread,route,started DESC);
    CREATE INDEX IF NOT EXISTS wake_runs_day ON wake_runs(day);
    CREATE UNIQUE INDEX IF NOT EXISTS wake_one_running ON wake_runs(status) WHERE status='running';
  `);

  const readWindow = db.prepare('SELECT id,COALESCE(route,?) AS route,model,context_budget,cache_mode FROM chat_windows WHERE id=?');
  const readSetting = db.prepare('SELECT * FROM wake_settings WHERE thread=? AND route=?');
  const readHistory = db.prepare('SELECT * FROM wake_runs WHERE thread=? AND route=? ORDER BY started DESC,rowid DESC LIMIT ?');
  const readRun = db.prepare('SELECT * FROM wake_runs WHERE id=?');
  const latestTurn = db.prepare('SELECT id,created,answer,stopped,budget_blocked FROM turns WHERE thread=? ORDER BY id DESC LIMIT 1');
  const lastHuman = db.prepare(`SELECT id,created FROM turns WHERE thread=? AND COALESCE(route,'')=?
    AND COALESCE(json_extract(draft,'$.wake'),0) != 1 AND id<? ORDER BY id DESC LIMIT 1`);
  const lastAssistant = db.prepare(`SELECT COALESCE(json_extract(answer,'$.ts'),created) AS at FROM turns
    WHERE thread=? AND COALESCE(route,'')=? AND answer IS NOT NULL AND id<? ORDER BY id DESC LIMIT 1`);
  const lastProactive = db.prepare(`SELECT human_id FROM wake_runs WHERE thread=? AND route=? AND status='completed'
    AND action='message' AND finished<=? ORDER BY started DESC,id DESC LIMIT 1`);

  function tx(work) {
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
  tx(() => {
    const columns = db.prepare('PRAGMA table_info(wake_runs)').all().map(column => column.name);
    if (!columns.includes('source')) db.exec('ALTER TABLE wake_runs ADD COLUMN source TEXT');
    const settingCols = db.prepare('PRAGMA table_info(wake_settings)').all().map(column => column.name);
    if (!settingCols.includes('next_note')) db.exec('ALTER TABLE wake_settings ADD COLUMN next_note TEXT');
    if (!settingCols.includes('auto_interval')) db.exec('ALTER TABLE wake_settings ADD COLUMN auto_interval INTEGER NOT NULL DEFAULT 1');
  });

  function windowFor(thread) {
    if (typeof thread !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(thread)) {
      throw wakeError(400, '窗口编号无效');
    }
    const window = readWindow.get('', thread);
    if (!window) throw wakeError(404, '找不到这个窗口');
    return window;
  }

  function settingsFor(window, create = false) {
    if (create) {
      db.prepare(`INSERT OR IGNORE INTO wake_settings
        (thread,route,enabled,interval_hours,quiet_start,quiet_end) VALUES(?,?,0,?,?,?)`)
        .run(window.id, window.route, defaultSettings.intervalHours, defaultSettings.quietStart, defaultSettings.quietEnd);
    }
    const row = readSetting.get(window.id, window.route);
    return {
      settings: row ? { enabled: Boolean(row.enabled), intervalHours: row.interval_hours,
        quietStart: row.quiet_start, quietEnd: row.quiet_end, autoInterval: row.auto_interval !== 0 } : { ...defaultSettings },
      nextAt: row?.next_at ?? null, nextSource: row?.next_source ?? null, nextNote: row?.next_note ?? null,
      waitTurn: row?.wait_turn ?? null, failures: row?.failures ?? 0, revision: row?.revision ?? 0
    };
  }

  function plan(window, nextAt, nextSource, waitTurn = null, nextNote = null) {
    db.prepare('UPDATE wake_settings SET next_at=?,next_source=?,wait_turn=?,next_note=? WHERE thread=? AND route=?')
      .run(nextAt, nextSource, waitTurn, nextAt == null ? null : nextNote, window.id, window.route);
  }

  function matchesTrial(trial, window, state) {
    return trial && window.id === trial.window.id && sameWindow(window, trial.window) &&
      state.nextSource === 'self' && state.nextAt === trial.at && trial.revision === state.revision;
  }

  // A local operator can arm only an existing alarm. The callback expires with this process.
  function armSelfAlarmOnce(thread, isoTime, advance = false) {
    const window = windowFor(thread);
    const state = settingsFor(window);
    const original = Date.parse(isoTime);
    const time = Number(now());
    if (oneShot || scheduleAllowed(thread) || state.settings.enabled || state.failures >= maxFailures ||
        state.nextSource !== 'self' || state.nextAt !== original || original <= time) {
      throw wakeError(409, '找不到可试响的未来闹钟');
    }
    const at = advance ? Math.min(original, time + minSelfAlarmMinutes * minute) : original;
    if (at !== original) plan(window, at, 'self', null, state.nextNote);
    const trial = oneShot = { window, at, revision: state.revision };
    const fire = async () => {
      if (oneShot !== trial || Number(now()) < at) return;
      oneShot = null;
      return run(thread, { manual: false, trial });
    };
    return { at, fire };
  }

  function defaultPlan(window, state, time) {
    const useInterval = state.settings.autoInterval !== false;
    const nextAt = state.settings.enabled && useInterval && state.failures < maxFailures
      ? time + state.settings.intervalHours * hour : null;
    plan(window, nextAt, nextAt == null ? null : 'default', null, null);
  }

  function status(thread) {
    const window = windowFor(thread);
    const state = settingsFor(window);
    const history = readHistory.all(thread, window.route, 12).map(historyEntry);
    const waiting = state.waitTurn != null &&
      state.waitTurn >= (lastHuman.get(thread, window.route, Number.MAX_SAFE_INTEGER)?.id ?? 0);
    const today = localParts(Number(now())).day;
    return {
      thread, settings: state.settings, scheduleAllowed: scheduleAllowed(thread),
      ...(matchesTrial(oneShot, window, state) && { oneShotArmed: true }),
      nextWakeAt: toIso(state.nextAt), nextWakeSource: state.nextSource, nextWakeNote: state.nextNote,
      waitForUser: waiting, paused: state.failures >= maxFailures, failureCount: state.failures,
      limits: { dailyRuns, perRunCalls, minIntervalMinutes },
      dailyRunsUsed: db.prepare('SELECT COUNT(*) AS count FROM wake_runs WHERE day=?').get(today).count,
      history, running: history.some(entry => entry.status === 'running')
    };
  }

  function configure(thread, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        (input.enabled !== undefined && typeof input.enabled !== 'boolean') ||
        (input.autoInterval !== undefined && typeof input.autoInterval !== 'boolean') ||
        (input.resume !== undefined && typeof input.resume !== 'boolean') ||
        (input.intervalHours !== undefined && (!Number.isFinite(input.intervalHours) ||
          input.intervalHours < minIntervalMinutes / 60 || input.intervalHours > 24)) ||
        [input.quietStart, input.quietEnd].some(value => value !== undefined &&
          (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))) ||
        (input.nextWakeAt != null && !validTime(input.nextWakeAt))) {
      throw wakeError(400, '唤醒设置无效');
    }
    if (!scheduleAllowed(thread) && (input.enabled === true || input.nextWakeAt != null)) {
      throw wakeError(409, '当前环境没有开放自动唤醒');
    }
    const time = Number(now());
    if (input.nextWakeAt != null && Date.parse(input.nextWakeAt) < time + minIntervalMinutes * minute) {
      throw wakeError(400, '下次唤醒至少间隔 30 分钟');
    }
    tx(() => {
      const window = windowFor(thread);
      const state = settingsFor(window, true);
      const { enabled = state.settings.enabled, intervalHours = state.settings.intervalHours,
        quietStart = state.settings.quietStart, quietEnd = state.settings.quietEnd,
        autoInterval = state.settings.autoInterval, resume } = input;
      const failures = resume ? 0 : state.failures;
      db.prepare(`UPDATE wake_settings SET enabled=?,interval_hours=?,quiet_start=?,quiet_end=?,auto_interval=?,failures=?,
        revision=revision+1 WHERE thread=? AND route=?`)
        .run(Number(enabled), intervalHours, quietStart, quietEnd, Number(autoInterval), failures, thread, window.route);
      if (failures >= maxFailures || input.enabled === false || (!enabled && input.nextWakeAt === null)) {
        plan(window, null, null);
      } else if (!enabled) return;
      else if (input.nextWakeAt != null) plan(window, Date.parse(input.nextWakeAt), 'user');
      else if (!state.settings.enabled && state.nextSource === 'self' && state.nextAt > time && input.nextWakeAt !== null) {
        return;
      } else if (input.nextWakeAt === null) {
        if (autoInterval) defaultPlan(window, { settings: { enabled, intervalHours, autoInterval }, failures }, time);
        else plan(window, null, null);
      } else if (autoInterval === false && state.nextSource === 'default') {
        plan(window, null, null);
      } else if (resume || !state.settings.enabled ||
          (autoInterval && state.nextAt == null && state.settings.autoInterval === false) ||
          (state.nextSource === 'default' && intervalHours !== state.settings.intervalHours)) {
        defaultPlan(window, { settings: { enabled, intervalHours, autoInterval }, failures }, time);
      }
    });
    return status(thread);
  }

  function scheduleSelf(thread, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { status: 'error', error: 'invalid_alarm', notice: '闹钟参数格式无效。' };
    }
    const time = Number(now());
    if (input.cancel === true) {
      tx(() => {
        const window = windowFor(thread);
        settingsFor(window, true);
        db.prepare('UPDATE wake_settings SET revision=revision+1 WHERE thread=? AND route=?').run(window.id, window.route);
        plan(window, null, null, null, null);
      });
      return { status: 'ok', action: 'cancelled', nextWakeAt: null, note: null, scheduleAllowed: scheduleAllowed(thread) };
    }
    let target = NaN;
    if (typeof input.at === 'string' && validTime(input.at)) target = Date.parse(input.at);
    else if (Number.isInteger(input.minutes)) target = time + input.minutes * minute;
    if (!Number.isFinite(target)) {
      return { status: 'error', error: 'invalid_time', notice: '请提供带时区的绝对时间 at，或 5 到 10080 之间的分钟数 minutes。' };
    }
    if (target < time + minSelfAlarmMinutes * minute) {
      return { status: 'error', error: 'too_soon', notice: `小闹钟至少要定在 ${minSelfAlarmMinutes} 分钟以后。` };
    }
    if (target > time + maxSelfAlarmDays * 24 * hour) {
      return { status: 'error', error: 'too_far', notice: `小闹钟最多约在 ${maxSelfAlarmDays} 天以内。` };
    }
    const note = typeof input.note === 'string' ? input.note.trim().slice(0, 160) : '';
    tx(() => {
      const window = windowFor(thread);
      settingsFor(window, true);
      db.prepare('UPDATE wake_settings SET revision=revision+1 WHERE thread=? AND route=?').run(window.id, window.route);
      plan(window, target, 'self', null, note || null);
    });
    return {
      status: 'ok', action: 'scheduled', nextWakeAt: toIso(target),
      note: note || null, scheduleAllowed: scheduleAllowed(thread)
    };
  }

  function context(thread, { beforeTurnId = Number.MAX_SAFE_INTEGER } = {}) {
    const window = windowFor(thread);
    const cutoff = db.prepare("SELECT created,COALESCE(route,'') AS route FROM turns WHERE thread=? AND id=?")
      .get(thread, beforeTurnId);
    const route = cutoff?.route ?? window.route;
    const human = lastHuman.get(thread, route, beforeTurnId);
    const assistant = lastAssistant.get(thread, route, beforeTurnId);
    const time = cutoff ? Date.parse(cutoff.created) : Number(now());
    const lastWake = db.prepare(`SELECT action,finished FROM wake_runs WHERE thread=? AND route=?
      AND status='completed' AND finished<=? ORDER BY finished DESC,rowid DESC LIMIT 1`).get(thread, route, time);
    const recentActions = db.prepare(`SELECT action,finished,result,excerpt FROM wake_runs
      WHERE thread=? AND route=? AND status='completed' AND action IN ('note','diary')
        AND finished BETWEEN ? AND ? AND COALESCE(human_id,0)<=?
      ORDER BY finished DESC,rowid DESC LIMIT 3`).all(thread, route, human ? Date.parse(human.created) : 0, time, human?.id ?? 0)
      .map(row => {
        const result = JSON.parse(row.result);
        return { action: row.action, at: toIso(row.finished), ...(row.action === 'note' && { excerpt: row.excerpt }), ...(typeof result?.date === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(result.date) && { date: result.date }) };
      });
    const proactive = lastProactive.get(thread, route, time);
    return {
      now: toIso(time), lastHumanAt: human?.created ?? null, lastAssistantAt: assistant?.at ?? null,
      lastWakeAt: toIso(lastWake?.finished), lastWakeAction: lastWake?.action ?? null,
      waitingForReply: Boolean(proactive && (proactive.human_id ?? 0) >= (human?.id ?? 0)),
      recentActions
    };
  }

  function reap(time) {
    const expired = db.prepare("SELECT * FROM wake_runs WHERE status='running' AND started<=?").all(time - runTimeout);
    for (const run of expired) {
      const window = { id: run.thread, route: run.route };
      fail(run.id, window, time, '唤醒运行超时');
    }
  }

  function fail(id, window, time, reason, usage = null, source = null) {
    db.prepare("UPDATE wake_runs SET status='failed',finished=?,reason=?,usage=?,source=COALESCE(?,source) WHERE id=?")
      .run(time, reason, usage, source, id);
    db.prepare('UPDATE wake_settings SET failures=failures+1 WHERE thread=? AND route=?').run(window.id, window.route);
    const state = settingsFor(window);
    if (state.failures >= maxFailures || state.nextAt == null) defaultPlan(window, state, time);
  }

  function sameWindow(before, after) {
    return ['route', 'model', 'context_budget', 'cache_mode'].every(key => before[key] === after[key]);
  }

  function sameTurn(before, after) {
    return ['id', 'answer', 'stopped', 'budget_blocked'].every(key => before?.[key] === after?.[key]);
  }

  async function run(thread, { manual = true, trial = null } = {}) {
    const time = Number(now());
    tx(() => reap(time));
    const start = tx(() => {
      const window = windowFor(thread);
      const state = settingsFor(window, true);
      if (state.failures >= maxFailures) throw wakeError(409, '连续运行失败，请先恢复唤醒');
      const allowed = trial ? matchesTrial(trial, window, state) : scheduleAllowed(thread) && state.settings.enabled;
      if (!manual && (!allowed || state.nextAt == null ||
          state.nextAt > time || time - state.nextAt > dueGrace)) throw wakeError(409, '没有到期的自动唤醒');
      const turn = latestTurn.get(thread);
      if (isBusy(thread) || (turn && !turn.answer && !turn.stopped && !turn.budget_blocked &&
          time - Date.parse(turn.created) < runTimeout)) throw wakeError(409, '对话正在等待回复');
      if (db.prepare("SELECT 1 FROM wake_runs WHERE status='running'").get()) throw wakeError(409, '已有唤醒正在运行');
      const { day } = localParts(time);
      if (db.prepare('SELECT COUNT(*) AS count FROM wake_runs WHERE day=?').get(day).count >= dailyRuns) {
        throw wakeError(409, '已达到当天的唤醒次数上限');
      }
      const human = lastHuman.get(thread, window.route, Number.MAX_SAFE_INTEGER)?.id ?? 0;
      const { lastInsertRowid: id } = db.prepare(`INSERT INTO wake_runs(thread,route,trigger,status,started,day,human_id,source)
        VALUES(?,?,?,'running',?,?,?,?)`).run(thread, window.route, manual ? 'manual' : 'scheduled', time, day, human,
          JSON.stringify(sourceRecord(null, window)));
      if (!manual) plan(window, null, null);
      const card = context(thread);
      if (state.nextNote) card.alarmNote = state.nextNote;
      card.quietHours = quietHours(state.settings,time);
      card.chatJustActive = !manual && time - Math.max(Date.parse(card.lastHumanAt) || 0, Date.parse(card.lastAssistantAt) || 0) < 2 * minute;
      return { id, window, state, turn, human, card };
    });
    const { id, window, state, turn, human, card } = start;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), runTimeout);
    let usage = null;
    let source = null;
    try {
      const expired = new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      const decision = normalizeDecision(await Promise.race([
        decide({ thread, context: card, manual, signal: controller.signal,
          expectedRoute: window.route, expectedModel: window.model }), expired
      ]));
      usage = decision.usage == null ? null : JSON.stringify(decision.usage);
      source = JSON.stringify(sourceRecord(decision.source, window));
      const finished = Number(now());
      tx(() => {
        if (readRun.get(id)?.status !== 'running') return;
        if (finished - time >= runTimeout) {
          fail(id, window, finished, '唤醒运行超时', usage, source);
          return;
        }
        const current = settingsFor(window);
        const changed = !sameWindow(window, windowFor(thread)) || current.revision !== state.revision ||
          isBusy(thread) || !sameTurn(turn, latestTurn.get(thread));
        const skipped = reason => {
          db.prepare("UPDATE wake_runs SET status='skipped',action=?,reason=?,finished=?,usage=?,source=? WHERE id=?")
            .run(decision.action, reason, finished, usage, source, id);
          if (current.revision === state.revision && current.nextAt == null) defaultPlan(window, current, finished);
        };
        if (changed) return skipped('窗口或对话已有变化');
        if (!manual && !trial && !scheduleAllowed(thread)) return skipped('自动唤醒已暂停');
        const previous = lastProactive.get(thread, window.route, finished);
        const next = () => {
          db.prepare('UPDATE wake_settings SET failures=0 WHERE thread=? AND route=?').run(thread, window.route);
          if (decision.waitForUser) plan(window, null, null, human);
          else if (decision.nextWakeAt != null) {
            plan(window, Math.max(Date.parse(decision.nextWakeAt), finished + minIntervalMinutes * minute), 'self');
          } else defaultPlan(window, { ...current, failures: 0 }, finished);
        };
        if (decision.action === 'message') {
          const noReply = previous && (previous.human_id ?? 0) >= human;
          if (noReply || card.chatJustActive || quietHours(current.settings, finished)) {
            skipped(noReply ? '上一条主动消息还在等 Iris 回复' : card.chatJustActive ? '刚刚聊过，先让一让' : '现在是静音时间');
            next();
            return;
          }
        }
        const result = decision.action === 'quiet' ? null
          : publish({ thread, action: decision.action, text: decision.text, runId: id });
        if (result?.then) throw new Error('Wake publish must be synchronous');
        const excerpt = decision.action === 'note' ? [...decision.text].slice(0, 72).join('') : null;
        db.prepare(`UPDATE wake_runs SET status='completed',action=?,reason=?,finished=?,usage=?,result=?,excerpt=?,source=? WHERE id=?`)
          .run(decision.action, decision.reason, finished, usage, result == null ? null : JSON.stringify(result), excerpt, source, id);
        next();
      });
    } catch (error) {
      tx(() => {
        if (readRun.get(id)?.status === 'running') {
          // Persist only known local diagnostics, never provider text or generated content.
          let reason = usage ? '醒来行动未能保存' : '唤醒暂时未能完成';
          if (controller.signal.aborted || error?.name === 'AbortError') reason = '唤醒请求超时或已中止';
          else if (error?.code === 'OUTPUT_LIMIT') reason = '醒来决定超出模型输出上限';
          else if (error?.message === 'Invalid wake decision') reason = '醒来决定的字段不符合约定';
          else if (['模型未返回有效的醒来决定。','模型服务返回的内容不完整或格式不兼容','连接模型服务失败',
              '醒来状态卡无效或过长。','请在杂物间填写线路密钥。'].includes(error?.message) ||
              /^模型服务未返回可用的事件流（HTTP \d{3}）$/.test(error?.message)) reason = error.message;
          fail(id, window, Number(now()), reason, usage, source);
        }
      });
    } finally {
      clearTimeout(timeout);
    }
    return { ...status(thread), run: historyEntry(readRun.get(id)) };
  }

  const activeSettings = db.prepare(`SELECT s.thread AS id,s.route FROM wake_settings s
    JOIN chat_windows w ON w.id=s.thread AND COALESCE(w.route,'')=s.route WHERE s.enabled=1 AND s.failures<?`);
  tx(() => {
    const time = Number(now());
    reap(time);
    for (const window of activeSettings.all(maxFailures)) {
      const state = settingsFor(window);
      if (state.nextAt != null && state.nextAt <= time) defaultPlan(window, state, time);
    }
  });

  async function tick() {
    const due = tx(() => {
      const time = Number(now());
      reap(time);
      return activeSettings.all(maxFailures).filter(window => {
        if (!scheduleAllowed(window.id)) return false;
        const state = settingsFor(window);
        if (state.waitTurn != null) {
          const human = lastHuman.get(window.id, window.route, Number.MAX_SAFE_INTEGER);
          if (human && human.id > state.waitTurn) defaultPlan(window, state, time);
          return false;
        }
        if (state.nextAt == null) {
          if (state.settings.autoInterval !== false) defaultPlan(window, state, time);
          return false;
        }
        if (time - state.nextAt > dueGrace) {
          defaultPlan(window, state, time);
          return false;
        }
        return state.nextAt <= time;
      });
    });
    for (const window of due) {
      try {
        await run(window.id, { manual: false });
      } catch (error) {
        if (error.status !== 409) throw error;
        tx(() => {
          const state = settingsFor(window);
          const time = Number(now());
          if (state.nextAt != null && state.nextAt <= time) defaultPlan(window, state, time);
        });
      }
    }
  }

  return { status, run: (thread, { manual = true } = {}) => run(thread, { manual }),
    configure, scheduleSelf, armSelfAlarmOnce, tick, context };
}
