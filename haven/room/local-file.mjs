export const fileLimit = 4 * 1024 * 1024;
const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp3: 'audio/mpeg', wav: 'audio/wav' };
const textExtensions = ['txt', 'md', 'csv', 'json', 'log'];
export const acceptedFiles = [...Object.keys(types), ...textExtensions].map(ext => '.' + ext).join(',');

export function validLocalFile(file) {
  if (!file || typeof file !== 'object' || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 255) return false;
  const ext = file.name.split('.').pop().toLowerCase();
  if (file.kind === 'text') return textExtensions.includes(ext) && typeof file.text === 'string' && file.text.length <= 32000;
  const mime = Object.hasOwn(types, ext) && types[ext];
  if (!mime || file.kind !== mime.split('/')[0] || typeof file.src !== 'string') return false;
  const prefix = 'data:' + mime + ';base64,';
  const data = file.src.slice(prefix.length);
  return file.src.startsWith(prefix) && data.length > 0 && data.length <= 4 * Math.ceil(fileLimit / 3) &&
    data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

export function mediaOf(attachment) {
  return attachment?.kind === 'text' || attachment?.src?.startsWith('data:') ? attachment : attachment?.kind || '';
}

export async function readLocalFile(file) {
  const name = file.name, ext = name.split('.').pop().toLowerCase();
  if (file.size > fileLimit) throw Error('请选择 4 MB 以内的文件。');
  if (textExtensions.includes(ext)) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (text.length > 32000) throw Error('文本附件最多可放 32000 字。');
    return { kind: 'text', name, text };
  }
  if (!Object.hasOwn(types, ext)) throw Error('支持 JPG、PNG、WebP、MP3、WAV 和 UTF-8 文本文件。');
  const mime = types[ext];
  const src = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(Error('没有读到文件，请重新选择。'));
    reader.readAsDataURL(file.slice(0, file.size, mime));
  });
  const attachment = { kind: mime.split('/')[0], name, src };
  if (!validLocalFile(attachment)) throw Error('附件为空或格式不支持。');
  return attachment;
}
