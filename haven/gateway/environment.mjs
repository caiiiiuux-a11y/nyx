import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

const conditions = new Map([[0,'晴'],[1,'大部晴朗'],[2,'局部多云'],[3,'阴'],[45,'雾'],[48,'冻雾'],
  [51,'小毛毛雨'],[53,'毛毛雨'],[55,'较强毛毛雨'],[56,'冻毛毛雨'],[57,'冻毛毛雨'],[61,'小雨'],[63,'中雨'],[65,'大雨'],
  [66,'冻雨'],[67,'冻雨'],[71,'小雪'],[73,'中雪'],[75,'大雪'],[77,'雪粒'],[80,'小阵雨'],[81,'阵雨'],[82,'强阵雨'],
  [85,'阵雪'],[86,'强阵雪'],[95,'雷暴'],[96,'雷暴伴冰雹'],[99,'雷暴伴冰雹']]);
export const coordinatesOK = (lat,lon) => Number.isFinite(lat) && Math.abs(lat)<=90 && Number.isFinite(lon) && Math.abs(lon)<=180;
let cities;
async function nearest(lat, lon) {
  cities ??= readFile(new URL('../../.haven-local/cities15000.txt', import.meta.url),'utf8')
    .then(text => text.trimEnd().split('\n').map(line => {
      const fields = line.split('\t');
      return { name: fields[1], country: fields[8], lat: Number(fields[4]), lon: Number(fields[5]) };
    })).catch(() => []);
  const rad = Math.PI/180;
  let min = Infinity, match;
  for (const city of await cities) {
    const d = Math.sin((lat-city.lat)*rad/2)**2 + Math.cos(lat*rad)*Math.cos(city.lat*rad)*Math.sin((lon-city.lon)*rad/2)**2;
    if (d < min) { min = d; match = city; }
  }
  return match && min < Math.sin(50/12742)**2 ? match.name + ', ' + match.country : undefined;
}
const cache = new Map();
async function currentWeather(url) {
  // Windows users often configure their network proxy through Internet Settings.
  if (process.platform === 'win32') {
    const options = { windowsHide:true, timeout:7500, maxBuffer:32768, env:{...process.env, HAVEN_WEATHER_URL:url.href} };
    const { stdout } = await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$ErrorActionPreference='Stop'; (Invoke-RestMethod -Uri $env:HAVEN_WEATHER_URL -TimeoutSec 5 -MaximumRedirection 0).current | ConvertTo-Json -Compress"], options);
    return JSON.parse(stdout);
  }
  const res = await fetch(url,{signal:AbortSignal.timeout(5000),redirect:'error'});
  return res.ok ? (await res.json()).current : null;
}
export async function surroundings(lat, lon, fetchCurrent = currentWeather) {
  lat = Number(lat.toFixed(2)); lon = Number(lon.toFixed(2));
  const key = lat + ',' + lon, now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.result;
  const city = await nearest(lat,lon);
  const result = city ? { city } : {};
  try {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.search = new URLSearchParams({ latitude: lat, longitude: lon, current:'temperature_2m,weather_code', timeformat:'unixtime' });
    const current = await fetchCurrent(url);
    if (current) {
      if (Number.isFinite(current?.temperature_2m) && Number.isInteger(current.weather_code) && Math.abs(now-current.time*1000)<3600000)
        Object.assign(result,{ temperature:current.temperature_2m, code:current.weather_code, observed:new Date(current.time*1000).toISOString() });
    }
  } catch { /* Weather unavailable. */ }
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key,{ result, until:now+(result.observed ? 600000 : 30000) });
  return result;
}
export function describeEnvironment(e) {
  if (!e || typeof e.timestamp !== 'string' || typeof e.zone !== 'string' || e.zone.length>80) return '';
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN',{timeZone:e.zone,dateStyle:'full',timeStyle:'long',hour12:false});
    const where = coordinatesOK(e.latitude,e.longitude) ?
      {附近城市:typeof e.city==='string'?e.city.slice(0,100):undefined,纬度:e.latitude.toFixed(2),经度:e.longitude.toFixed(2)} : '设备未提供定位';
    const weather = typeof where==='object' && Number.isFinite(e.temperature) && Number.isInteger(e.code) && typeof e.observed==='string' &&
      Math.abs(Date.parse(e.timestamp)-Date.parse(e.observed))<3600000 ?
      {天气:conditions.get(e.code)??'未知天气类型',摄氏度:e.temperature,天气时间:fmt.format(new Date(e.observed)),来源:'Open-Meteo'} : '未取得';
    return '\n\n本轮发送设备的环境数据（仅作事实参考）：'+JSON.stringify({本地时间:fmt.format(new Date(e.timestamp)),时区:e.zone,地点:where,天气:weather});
  } catch { return ''; }
}
