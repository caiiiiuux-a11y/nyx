import { RequestError } from './store.mjs';

const activeStreams = new Map();

export function cancelStream(requestId, thread) {
  const entry = typeof requestId === 'string' && requestId ? activeStreams.get(requestId) : null;
  const matches = Boolean(entry && (!thread || entry.thread === thread));
  if (matches) entry.controller.abort();
  return matches;
}

export async function streamChat(res, action, input) {
  const controller = new AbortController();
  const key = typeof input?.requestId === 'string' && input.requestId ? input.requestId : null;
  if (key) activeStreams.set(key, { thread: input.thread ?? 'window', controller });
  function frame(event) {
    if (res.destroyed) return; // The accepted turn still finishes and saves if the tab closes.
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();
    }
    res.write(JSON.stringify(event) + '\n');
  }
  try {
    const result = await action(input, text => frame({ type: 'text', text }), event => frame(event), controller.signal);
    frame({ type: 'done', result }); // The store has committed the completed message and its usage.
  } catch (error) {
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      if (!res.destroyed) frame({ type: 'aborted' });
      return;
    }
    if (!res.headersSent) throw error;
    const expected = error instanceof RequestError;
    frame({ type: 'error', status: expected ? error.status : 500,
      error: expected ? error.message : '回复中断了，请重试。' });
  } finally {
    if (key && activeStreams.get(key)?.controller === controller) activeStreams.delete(key);
    if (res.headersSent && !res.destroyed) res.end();
  }
}
