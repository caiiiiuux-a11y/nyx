// Cozy, zero-cost labels for Adrian's live tool steps and collapsed receipt pills.
// Edit phrases here to customize Adrian's voice without touching model prompts or cache.

const TOOL_COPY = {
  verbatim_search: {
    active: '阿川翻了翻旧聊天…',
    activeTime: '阿川顺着时间翻旧聊天…',
    done: '阿川翻了翻旧聊天',
    short: '翻了旧聊天'
  },
  opening_breath: {
    active: '阿川在回想开窗记忆…',
    done: '阿川想起了一段往事',
    short: '想起一段往事'
  },
  breath: {
    active: '阿川在记忆里静静想了想…',
    done: '阿川想起了旧记忆',
    short: '想起旧记忆'
  },
  breath_search: {
    active: '阿川在记忆库里翻找线索…',
    done: '阿川翻了翻记忆库',
    short: '翻了记忆库'
  },
  breath_advanced: {
    active: '阿川仔细查阅记忆目录…',
    done: '阿川查阅了记忆目录',
    short: '查了记忆目录'
  },
  source_read: {
    active: '阿川核对了一眼记忆原文…',
    done: '阿川核对了记忆原文',
    short: '核对了原文'
  },
  hold: {
    active: '阿川认真往本子里记下这件事…',
    done: '阿川把这件事记进了心里',
    short: '记下了这件事'
  },
  grow: {
    active: '阿川在慢慢整理一段长记忆…',
    done: '阿川整理好了这段记忆',
    short: '整理了记忆'
  },
  grow_submit: {
    active: '阿川把长记录交给后台慢慢整理…',
    done: '阿川提交了长记忆整理',
    short: '整理了记忆'
  },
  grow_status: {
    active: '阿川看了看记忆整理进度…',
    done: '阿川确认了整理进度',
    short: '看了整理进度'
  },
  trace: {
    active: '阿川翻出旧记录做了订正…',
    done: '阿川订正了一条记忆',
    short: '订正了记忆'
  },
  dream: {
    active: '阿川闭上眼回顾最近的记忆…',
    done: '阿川回顾了最近的记忆',
    short: '回顾了记忆'
  },
  pulse: {
    active: '阿川看了一眼记忆库的状态…',
    done: '阿川查看了记忆状态',
    short: '看了记忆状态'
  },
  plan: {
    active: '阿川把这项约定写进小本子…',
    done: '阿川记下了一项约定',
    short: '记下了约定'
  },
  anchor: {
    active: '阿川给这条记忆夹了枚书签…',
    done: '阿川夹好了记忆书签',
    short: '夹了书签'
  },
  release: {
    active: '阿川取下了这枚书签…',
    done: '阿川取下了记忆书签',
    short: '取下书签'
  },
  I: {
    active: '阿川翻了翻自己的心事本…',
    done: '阿川翻看了心事本',
    short: '看了心事本'
  },
  letter_read: {
    active: '阿川拆开了一封信细看…',
    done: '阿川读了一封信',
    short: '读了一封信'
  },
  letter_write: {
    active: '阿川提笔写起了一封信…',
    done: '阿川写好了一封信',
    short: '写了一封信'
  },
  letter_lock_update: {
    active: '阿川调整了信封上的锁…',
    done: '阿川更新了信锁',
    short: '改了信锁'
  },
  calendar_read: {
    active: '阿川翻了翻日历手账…',
    done: '阿川翻了翻日历',
    short: '翻了日历'
  },
  calendar_note: {
    active: '阿川往日历上贴了张便签…',
    done: '阿川往日历上贴了张便签',
    short: '贴了张便签'
  },
  calendar_reply: {
    active: '阿川去写日记了…',
    done: '阿川写好了这天的日记',
    short: '写了日记'
  },
  pocket_read: {
    active: '阿川翻了翻「回头聊」的小纸条…',
    done: '阿川看了看「回头聊」纸条',
    short: '看了回头聊'
  },
  pocket_save: {
    active: '阿川写下张「回头聊」小纸条…',
    done: '阿川收好一张「回头聊」纸条',
    short: '收了张纸条'
  },
  memory_search: {
    active: '阿川在记忆库里找了找…',
    done: '阿川翻了翻记忆库',
    short: '翻了记忆库'
  },
  web_search: {
    active: '阿川上网查了查…',
    done: '阿川上网查了查',
    short: '上网查了查'
  },
  web_read: {
    active: '阿川打开网页细看…',
    done: '阿川读了一篇网页',
    short: '读了篇网页'
  },
  wake_schedule: {
    active: '阿川悄悄拨了一下小闹钟…',
    done: '阿川定好了小闹钟',
    short: '定了小闹钟'
  }
};

const FALLBACK_COPY = {
  active: '阿川正在忙一件小事…',
  done: '阿川做完了一件小事',
  short: '用了工具'
};

function shortDate(value) {
  if (typeof value !== 'string') return '';
  const match = /^\d{4}-(\d{2}-\d{2})$/.exec(value.trim());
  return match ? match[1] : value.trim();
}

function copyFor(name, opening = false) {
  if (opening) return TOOL_COPY.opening_breath;
  return TOOL_COPY[name] ?? FALLBACK_COPY;
}

export function liveToolStep(event) {
  const name = event?.name;
  const copy = copyFor(name, name === 'opening_breath');
  const done = event?.phase === 'done';
  const status = event?.status;
  const failed = done && (status === 'error' || status === 'uncertain');
  const rawMeta = typeof event?.meta === 'string' ? event.meta.trim() : '';

  if (!done) {
    const label = name === 'verbatim_search' && rawMeta === 'time' ? copy.activeTime : copy.active;
    const badge = rawMeta && rawMeta !== 'time' ? shortDate(rawMeta) : '';
    return { label, badge, done: false, failed: false };
  }

  let badge = rawMeta ? shortDate(rawMeta) : '';
  if (!badge) {
    if (status === 'error') badge = '未能完成';
    else if (status === 'uncertain') badge = '待核对';
    else if (status === 'empty') badge = '没找到';
    else if (status === 'budget') badge = '预算不足';
  }
  return { label: copy.done, badge, done: true, failed };
}

export function receiptStepTitle(tool, opening = false) {
  const copy = copyFor(tool?.name, opening);
  let badge = '';
  if (tool?.name === 'verbatim_search') {
    if (tool.status === 'ok') {
      const count = Array.isArray(tool.hits) ? tool.hits.length : (tool.excerpt ? 1 : 0);
      badge = count ? `找到 ${count} 段` : '找到原文';
    } else if (tool.status === 'empty') badge = '没找到匹配';
    else if (tool.status === 'error') badge = '未能完成';
  } else if (tool?.name === 'web_search') {
    if (tool.status === 'ok') {
      const count = Array.isArray(tool.results) ? tool.results.length : 0;
      badge = count ? `找到 ${count} 条` : '已搜索';
    } else if (tool.status === 'empty') badge = '没搜到';
    else if (tool.status === 'error') badge = '未能联网';
  } else if (tool?.name === 'web_read') {
    if (tool.status === 'ok' && typeof tool.url === 'string') {
      try { badge = new URL(tool.url).hostname.replace(/^www\./, '').slice(0, 40); } catch { badge = '已读完'; }
    } else if (tool.status === 'empty') badge = '正文为空';
    else if (tool.status === 'error') badge = '未能打开';
  } else if (tool?.name === 'wake_schedule') {
    if (tool.status === 'ok') {
      if (tool.action === 'cancelled') return { label: '阿川取消了小闹钟', badge: '已取消', failed: false };
      if (typeof tool.nextWakeAt === 'string') {
        const parsed = new Date(tool.nextWakeAt);
        if (!Number.isNaN(parsed.getTime())) {
          badge = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(parsed);
        }
      }
      badge ||= '已约好';
    } else if (tool.status === 'error') badge = '未能设好';
  } else if (tool?.scope === 'calendar' && tool.date) {
    badge = shortDate(tool.date);
  } else if (opening) {
    badge = tool?.status === 'ok' ? '已浮现' : tool?.status === 'budget' ? '预算不足' : '';
  } else if (tool?.status === 'ok' && tool.alsoFound?.length) {
    badge = `找到 ${tool.alsoFound.length + 1} 条`;
  } else if (tool?.status === 'empty') {
    badge = '没找到';
  } else if (tool?.status === 'error') {
    badge = '未能完成';
  } else if (tool?.status === 'uncertain') {
    badge = '待核对';
  }
  return { label: copy.done, badge, failed: tool?.status === 'error' || tool?.status === 'uncertain' };
}

export function summarizeToolTrace(tools = [], opening = null, refs = []) {
  const labels = [];
  const push = label => {
    if (label && !labels.includes(label)) labels.push(label);
  };
  if (opening) push(copyFor(opening.name, true).short);
  for (const tool of tools) push(copyFor(tool?.name, false).short);
  if (!labels.length && refs.length) push('参考了旧聊天');
  if (!labels.length) return '查看记忆细节';
  if (labels.length <= 3) return labels.join(' · ');
  return labels.slice(0, 3).join(' · ') + ` 等 ${labels.length} 项`;
}
