import { createHash } from 'node:crypto';

export const pocketTools = [
  {name:'pocket_save', scope:'pocket', description:'把想留到以后聊的一件事写成阿川署名的纸条。每轮最多新收一张。可另附 Iris 本轮消息中的逐字引文。',
    parameters:{type:'object', properties:{text:{type:'string',description:'想聊的事，最多 600 字'},quote:{type:'string',description:'可选，Iris 本轮的连续原文，最多 400 字'}},required:['text']}},
  {name:'pocket_read', scope:'pocket', description:'从 For later 口袋翻最多三张待聊纸条的短摘录。传 id 展开选中的纸条；用 before 翻下一页，长纸条用 nextOffset 继续。打开不改变待聊状态。',
    parameters:{type:'object',properties:{id:{type:'string'},before:{type:'string'},offset:{type:'integer',minimum:0}},required:[]}}
];

export function usePocket(pocket, name, args, human) {
  const receipt = {name,scope:'pocket',status:'ok'};
  if (name === 'pocket_save') {
    const {text,quote} = args;
    if (typeof text !== 'string' || !text.trim() || text.length > 600 ||
        (quote !== undefined && (typeof quote !== 'string' || !quote.trim() || quote.length > 400 || !human.text.includes(quote)))) {
      return {receipt:{...receipt,status:'error'},evidence:{saved:false,notice:'检查字数；引文须逐字出自 Iris 本轮消息。'}};
    }
    const hash = createHash('sha256').update(JSON.stringify(['pocket',human.meta.thread,human.id])).digest('hex');
    const id = [hash.slice(0,8),hash.slice(8,12),'4'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
    const {note,created} = pocket.create({id,text,author:'Adrian',createdAt:human.ts,discussed:false,attachmentNames:[]},
      quote ? {text:quote,thread:human.meta.thread,messageId:human.id} : undefined);
    return {receipt:{...receipt,output:note.text},evidence:{created,id,note:note.text}};
  }
  if (args.id === undefined && args.offset === undefined && (args.before === undefined || typeof args.before === 'string')) {
    const page = pocket.pending(args.before);
    const notes = page.slice(0,3).map(({id,author,text}) => ({id,author,excerpt:[...text].slice(0,80).join('')}));
    return {receipt:{...receipt,status:notes.length?'ok':'empty',output:notes.map(n=>n.excerpt).join('\n')},evidence:{notes,...(page.length>3 && {before:notes.at(-1).id})}};
  }
  if (args.before !== undefined || typeof args.id !== 'string' || !args.id || !Number.isSafeInteger(args.offset ?? 0) || (args.offset ?? 0)<0)
    return {receipt:{...receipt,status:'error'},evidence:{error:'invalid_arguments'}};
  let note;
  try { note=pocket.read(args.id).note; } catch (error) {
    if(error.status!==404) throw error;
    return {receipt:{...receipt,status:'empty'},evidence:{found:false}};
  }
  const offset=args.offset ?? 0, chars=[...note.text], text=chars.slice(offset,offset+600).join('');
  return {receipt:{...receipt,output:text},evidence:{id:note.id,author:note.author,text,originalQuote:note.originalQuote?.text,
    ...(offset+600<chars.length && {nextOffset:offset+600})}};
}
