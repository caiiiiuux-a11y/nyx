// The loopback server selects this adapter. The public preview never imports it.
import { mediaOf } from './local-file.mjs';
import { windowLocation } from './window-location.js';
import { randomUUIDv4 } from './random-id.js';

function requestFailure(status, notice) {
  const failure = new Error('Local chat request failed (' + status + ')');
  failure.status = status;
  if (typeof notice === 'string') failure.notice = notice;
  failure.retryable = [401, 403, 408, 413, 429].includes(status) ||
    (status === 409 && /线路|密钥/.test(failure.notice || ''));
  return failure;
}

function abortedError() {
  const error = new Error('已停止回复');
  error.name = 'AbortError';
  return error;
}

async function readChatStream(body, onStream) {
  const onText = typeof onStream === 'function' ? onStream : onStream?.onText;
  const onEvent = typeof onStream === 'object' ? onStream?.onEvent : undefined;
  const signal = typeof onStream === 'object' ? onStream?.signal : undefined;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      if (signal?.aborted) throw abortedError();
      const { done, value } = await reader.read();
      if (done) {
        if (signal?.aborted) throw abortedError();
        throw requestFailure(503, '回复途中连接断开，请重试以确认结果。');
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === 'text') onText?.(event.text);
        else if (event.type === 'tool' || event.type === 'status') onEvent?.(event);
        else if (event.type === 'aborted') throw abortedError();
        else if (event.type === 'done') return event.result;
        else if (event.type === 'error') throw requestFailure(event.status, event.error);
      }
    }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw abortedError();
    throw error;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function gatewayRequest(path, payload, onStream) {
  const signal = typeof onStream === 'object' ? onStream?.signal : undefined;
  const options = { cache: 'no-store', credentials: 'same-origin', ...(signal && { signal }) };
  if (payload) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    if (onStream) options.headers.Accept = 'application/x-ndjson';
    options.body = JSON.stringify(payload);
  }
  let response;
  try {
    response = await fetch('/app/' + path, options);
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw abortedError();
    throw error;
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw requestFailure(response.status, body?.error);
  }
  if (onStream && response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) {
    return readChatStream(response.body, onStream);
  }
  return response.json();
}

export function createGatewayChat(mediaAssets) {
  const active = windowLocation('haven.gateway.last-window.v1');
  const modelByThread = new Map();
  const routeByThread = new Map();
  const unconfirmed = new Map();
  const request = gatewayRequest;

  // On one route a retry has the same identity. Sending the same draft on a
  // different model starts a new request, even if an earlier turn is pending.
  function savedInput(message) {
    return { ...(message.meta.environment && { environment: message.meta.environment }), ...(message.meta.chatBubbles && { chatBubbles: true }), ...(message.meta.parts && { parts: message.meta.parts }), text: message.text, media: mediaOf(message.meta.attachments[0]), quote: message.meta.quote ?? null };
  }

  function savedRequest(message) {
    return { ...savedInput(message), thread: message.meta.thread, model: message.meta.retryModel,
      route: message.meta.retryRoute,
      requestId: message.meta.retryRequestId };
  }

  async function submit(path, input, original, onStream) {
    const thread = active.id;
    const model = original ? original.model : modelByThread.get(thread);
    const route = original ? original.route : routeByThread.get(thread);
    const key = JSON.stringify([thread, path, route, model, input]);
    let payload = original ?? unconfirmed.get(key);
    if (!payload) {
      payload = { ...input, thread, route, model, requestId: randomUUIDv4() };
    }
    unconfirmed.set(key, payload);
    if (typeof onStream === 'object') onStream?.onStart?.({ thread, requestId: payload.requestId });
    try {
      const result = await request(path, payload, onStream);
      unconfirmed.delete(key);
      return result;
    } catch (error) {
      if (error?.name === 'AbortError' && path === 'regenerate') unconfirmed.delete(key);
      else if (error.status >= 400 && error.status < 500 && !error.retryable) unconfirmed.delete(key);
      throw error;
    }
  }

  return {
    persistent: true,
    async windows() { return (await request('windows')).windows; },
    async createWindow(options = {}) {
      const id = 'create:' + JSON.stringify([active.id, options]);
      const requestId = unconfirmed.get(id) ?? randomUUIDv4();
      unconfirmed.set(id, requestId);
      try {
        const inheritRoute = document.documentElement.hasAttribute('data-live-lab');
        const result = await request('windows', { ...options, requestId, ...(inheritRoute && { sourceThread: active.id }) });
        unconfirmed.delete(id);
        return result.window;
      } catch (error) {
        if (error.status >= 400 && error.status < 500) unconfirmed.delete(id);
        throw error;
      }
    },
    openWindow(id) { active.select(id); },
    routes() { return request('routes?thread=' + encodeURIComponent(active.id)); },
    toolList(refresh = false) { return request('tools?thread=' + encodeURIComponent(active.id) + (refresh ? '&refresh=1' : '')); },
    refreshModels(settings) { return request('routes/models', { ...settings, thread: active.id }); },
    forgetKey(route) { return request('routes/forget-key', { route, thread: active.id }); },
    setMemorySource(route, source) { return request('routes/memory', { route, source, thread: active.id }); },
    setCalendar(route, enabled) { return request('routes/calendar', { route, enabled, thread: active.id }); },
    setWeb(route, enabled) { return request('routes/web', { route, enabled, thread: active.id }); },
    addProvider(settings) { return request('routes/providers', { ...settings, thread: active.id }); },
    persona() { return request('persona'); },
    savePersona(expectedVersion, instructions) { return request('persona', { expectedVersion, instructions }); },
    personaVersions() { return request('persona/versions'); },
    personaPreview() { return request('persona/preview?chatBubbles=1&thread=' + encodeURIComponent(active.id)); },
    async selectRoute(settings) {
      const thread = active.id;
      const state = await request('routes', { ...settings, thread });
      modelByThread.set(thread, state.model);
      routeByThread.set(thread, state.route);
      return state;
    },
    recentDelivery(thread, since) {
      return request('history?' + new URLSearchParams({thread, since, limit:32}));
    },
    async confirmedTurn(thread, requestId, since, humanId) {
      const { messages } = await request('history?' + new URLSearchParams({thread, since}));
      const human = messages.find(m => m.from === 'human' && (m.meta.clientRequestId === requestId || m.meta.retryRequestId === requestId || m.id === humanId));
      const answer = human && messages.find(m => m.id === human.id + 1 && m.from === 'ai');
      return answer ? [human, answer] : human ? [human] : null;
    },
    async room() {
      const thread = active.id;
      const room = await request('history?thread=' + encodeURIComponent(thread));
      modelByThread.set(thread, room.model);
      routeByThread.set(thread, room.route);
      for (const message of room.messages) {
        if (message.meta.retryRequestId) {
          const original = savedRequest(message);
          unconfirmed.set(JSON.stringify([thread, 'send', original.route, original.model, savedInput(message)]), original);
        }
      }
      if (active.id === thread && !new URL(location.href).searchParams.has('thread')) active.select(thread, false);
      return { ...room, date: new Date(), media: mediaAssets };
    },
    setContext(options) { return request('context', { ...options, thread: active.id }); },
    contextPreview() { return request('context/preview?thread=' + encodeURIComponent(active.id)); },
    async defaultWindowKey() {
      return (await request('provider-cache?thread=' + encodeURIComponent(active.id))).defaultWindowKey;
    },
    setDefaultWindowKey(enabled) {
      return request('provider-cache', { thread: active.id, route: routeByThread.get(active.id), enabled });
    },
    async selectModel(value) {
      const thread = active.id;
      const result = await request('model', { thread, route: routeByThread.get(thread), model: value });
      modelByThread.set(thread, result.model);
      return result;
    },
    async send(text, media, quote, onText, batch) {
      const input = { text, media, quote, ...(batch?.environment && { environment: batch.environment }), ...(batch && { chatBubbles: true }), ...(batch?.parts && { parts: batch.parts }) };
      const original = batch && { ...input, thread: active.id, model: batch.model, route: batch.route, requestId: batch.id };
      const result = await submit('send', input, original, onText);
      return result.messages;
    },
    async retryPending(message, onText) {
      const result = await submit('send', savedInput(message), savedRequest(message), onText);
      return result.messages;
    },
    async regenerate(id, onText) {
      const result = await submit('regenerate', { id }, undefined, onText);
      return result.message;
    },
    cancel(thread, requestId) {
      if (!requestId) return Promise.resolve({ cancelled: false });
      return request('cancel', { thread: thread ?? active.id, requestId }).catch(() => ({ cancelled: false }));
    }
  };
}
