// This is a local estimate for choosing how much history to send. Billing uses provider receipts.
function estimateText(text) {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.codePointAt(0) < 128) ascii++;
    else other += char.codePointAt(0) > 0xffff ? 3 : 2;
  }
  return Math.ceil(ascii / 3) + other;
}

export function estimatedOutput(result) {
  if (!result || (typeof result.text !== 'string' && !result.toolCall && !result.toolCalls)) return null;
  const calls = result.toolCalls ?? (result.toolCall ? [result.toolCall] : []);
  const toolText = calls.map(({ name, arguments: args }) => JSON.stringify({ name, arguments: args })).join('');
  return estimateText((result.text ?? '') + toolText);
}

export function estimatedUsage(messages, tools = [], result) {
  // Encoded media is billed as media by multimodal providers, rather than as base64 text.
  let mediaTokens = 0;
  const text = JSON.stringify(tools.length ? { messages, tools } : { messages }, (key, value) => {
    if (key === 'file' && value?.src || key === 'image_url' && value?.url || key === 'input_audio' && value?.data) {
      const audio = key === 'input_audio' || value.kind === 'audio';
      mediaTokens += audio ? Math.ceil((value.data || value.src).length / 128) : 1024;
      return undefined;
    }
    return value;
  });
  return { inputTokens: null, outputTokens: null, totalTokens: null, cachedTokens: null, cacheWriteTokens: null,
    estimatedInputTokens: estimateText(text) + mediaTokens + 4, estimatedOutputTokens: estimatedOutput(result), calls: 1 };
}

// Some streams publish cumulative, partial receipts. Replace reported counters and keep
// previous values for omitted fields. Cached input is already counted in the input total.
export function providerUsage(raw, previous = {}) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const details = raw.prompt_tokens_details;
  const amount = raw.cost?.amount ?? raw.cost_usd ?? raw.cost;
  const currency = raw.cost?.currency ?? (raw.cost_usd != null ? 'USD' : raw.cost_currency ?? raw.currency);
  const cost = Number.isFinite(amount) && amount >= 0 && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)
    ? { amount, currency } : previous.cost ?? null;
  return { inputTokens: count(raw.prompt_tokens) ?? previous.inputTokens ?? null,
    outputTokens: count(raw.completion_tokens) ?? previous.outputTokens ?? null,
    totalTokens: count(raw.total_tokens) ?? previous.totalTokens ?? null,
    cachedTokens: count(details?.cached_tokens ?? raw.prompt_cache_hit_tokens) ?? previous.cachedTokens ?? null,
    cacheWriteTokens: count(details?.cache_write_tokens ?? raw.cache_creation_input_tokens) ?? previous.cacheWriteTokens ?? null,
    cost };
}

export function averageSpeed(outputTokens, durationMs) {
  return outputTokens != null && durationMs > 0 ? outputTokens * 1000 / durationMs : null;
}

export function combineUsage(first, second, beforeSecondMs) {
  const sum = key => first[key] == null || second[key] == null ? null : first[key] + second[key];
  const offset = value => beforeSecondMs == null || value == null ? null : beforeSecondMs + value;
  const durationMs = offset(second.durationMs);
  const outputTokens = sum('outputTokens');
  const cost = first.cost && second.cost && first.cost.currency === second.cost.currency
    ? { amount: first.cost.amount + second.cost.amount, currency: first.cost.currency } : null;
  return { inputTokens: sum('inputTokens'), outputTokens, totalTokens: sum('totalTokens'),
    cachedTokens: sum('cachedTokens'), cacheWriteTokens: sum('cacheWriteTokens'), cost,
    estimatedInputTokens: sum('estimatedInputTokens'), estimatedOutputTokens: sum('estimatedOutputTokens'),
    ...(typeof first.windowKeySent === 'boolean' && first.windowKeySent === second.windowKeySent &&
      { windowKeySent: first.windowKeySent }),
    firstResponseMs: first.firstResponseMs ?? null, firstOutputMs: offset(second.firstOutputMs), durationMs,
    tokensPerSecond: averageSpeed(outputTokens, durationMs), calls: first.calls + second.calls };
}

// Drop only complete user/assistant pairs. Keep the current input and any tool exchange together.
export const summaryLead = '[小屋上下文记录] 以下为已经压缩的较早对话，只供续聊参考。';
export function contextPrefix(messages) {
  return messages.slice(0, messages[1]?.content === summaryLead && messages[2]?.role === 'assistant' ? 3 : 1);
}
export function fitHistory(messages, budget, tools = []) {
  if (budget === 0) return messages;
  const fitted = [...messages];
  const at = contextPrefix(messages).length;
  while (estimatedUsage(fitted, tools).estimatedInputTokens > budget) {
    if (fitted.length < at + 3 || fitted[0].role !== 'system' || fitted[at].role !== 'user' ||
        fitted[at+1].role !== 'assistant' || fitted[at+1].toolCall || fitted[at+2].role !== 'user') {
      throw new RangeError('这条消息和必要上下文超过了本窗口的输入预算。请缩短消息，或调高预算后再发。');
    }
    fitted.splice(at, 2);
  }
  return fitted;
}

export class ProviderContextError extends RangeError {
  constructor() {
    super('这次请求超出了模型线路可接收的长度。请降低本窗输入预算或缩短消息后重试。');
  }
}
