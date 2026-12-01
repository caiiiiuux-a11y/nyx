import { windowLocation } from './window-location.js';

const doors = document.querySelector('.room-doors');
const adrianDoor = document.getElementById('adrian-room-door');
const doorwayMoon = document.getElementById('adrian-doorway-moon');
const doorwayTime = document.getElementById('adrian-doorway-time');
const thread = new URLSearchParams(location.search).get('thread') ||
  windowLocation('haven.gateway.last-window.v1').id;
if (thread && adrianDoor) {
  adrianDoor.href = '/living/adrian/?' + new URLSearchParams({ thread });
}

// Editable hallway time-of-day copy (chosen by Adrian & Iris)
const HALLWAY_COPY = {
  morning: '小鹿醒啦，先去亲亲兔子',
  evening: '该回家啦，小鹿去门口接兔子',
  night:   '小鹿和兔子挤进一个被窝啦'
};

function currentSlot(date = new Date()) {
  const h = date.getHours();
  if (h >= 5 && h < 17) return 'morning';
  if (h >= 17 && h < 22) return 'evening';
  return 'night';
}

function pixelCrittersSvg(slot) {
  if (slot === 'morning') {
    return `<svg width="56" height="28" viewBox="0 0 28 14" xmlns="http://www.w3.org/2000/svg">
      <g class="px-kiss">
        <rect x="6" y="4" width="1" height="2" fill="#B57F53"/>
        <rect x="9" y="4" width="1" height="2" fill="#B57F53"/>
        <rect x="6" y="6" width="5" height="3" fill="#CE9A6D"/>
        <rect x="9" y="7" width="1" height="1" fill="#4A392C"/>
        <rect x="5" y="9" width="6" height="3" fill="#C68E5E"/>
        <rect x="7" y="10" width="1" height="1" fill="#F8EFE2"/>
        <rect x="5" y="12" width="1" height="2" fill="#A67249"/>
        <rect x="10" y="12" width="1" height="2" fill="#A67249"/>
      </g>
      <g class="px-heart" fill="#E19DA6">
        <rect x="12" y="2" width="1" height="1"/><rect x="14" y="2" width="1" height="1"/>
        <rect x="11" y="3" width="5" height="1"/><rect x="12" y="4" width="3" height="1"/><rect x="13" y="5" width="1" height="1"/>
      </g>
      <g class="px-hop">
        <rect x="18" y="4" width="1" height="3" fill="#FFFBF5"/>
        <rect x="20" y="4" width="1" height="3" fill="#FFFBF5"/>
        <rect x="18" y="5" width="1" height="1" fill="#E6B8BE"/>
        <rect x="17" y="7" width="5" height="4" fill="#FFFBF5"/>
        <rect x="18" y="8" width="1" height="1" fill="#594C40"/>
        <rect x="22" y="9" width="1" height="2" fill="#F0E3D4"/>
        <rect x="17" y="11" width="2" height="1" fill="#E6D8C8"/>
        <rect x="20" y="11" width="2" height="1" fill="#E6D8C8"/>
      </g>
    </svg>`;
  }
  if (slot === 'evening') {
    return `<svg width="56" height="28" viewBox="0 0 28 14" xmlns="http://www.w3.org/2000/svg">
      <rect x="2" y="2" width="4" height="11" fill="#DFCEBC"/>
      <rect x="3" y="3" width="2" height="4" fill="#F8E2B4" class="px-twinkle-1"/>
      <rect x="5" y="1" width="1" height="2" fill="#B49A7D"/>
      <g class="px-sleep" style="transform-origin:10px 12px;">
        <rect x="8" y="4" width="1" height="2" fill="#B57F53"/>
        <rect x="11" y="4" width="1" height="2" fill="#B57F53"/>
        <rect x="8" y="6" width="5" height="3" fill="#CE9A6D"/>
        <rect x="11" y="7" width="1" height="1" fill="#4A392C"/>
        <rect x="7" y="9" width="6" height="3" fill="#C68E5E"/>
        <rect x="9" y="10" width="1" height="1" fill="#F8EFE2"/>
        <rect x="7" y="12" width="1" height="2" fill="#A67249"/>
        <rect x="12" y="12" width="1" height="2" fill="#A67249"/>
      </g>
      <g class="px-hop">
        <rect x="20" y="4" width="1" height="3" fill="#FFFBF5"/>
        <rect x="22" y="4" width="1" height="3" fill="#FFFBF5"/>
        <rect x="20" y="5" width="1" height="1" fill="#E6B8BE"/>
        <rect x="19" y="7" width="5" height="4" fill="#FFFBF5"/>
        <rect x="20" y="8" width="1" height="1" fill="#594C40"/>
        <rect x="24" y="9" width="1" height="2" fill="#F0E3D4"/>
        <rect x="19" y="11" width="2" height="1" fill="#E6D8C8"/>
        <rect x="22" y="11" width="2" height="1" fill="#E6D8C8"/>
      </g>
    </svg>`;
  }
  return `<svg width="56" height="28" viewBox="0 0 28 14" xmlns="http://www.w3.org/2000/svg">
    <g class="px-sleep" style="transform-origin:14px 12px;">
      <rect x="8" y="5" width="1" height="2" fill="#B57F53"/>
      <rect x="11" y="5" width="1" height="2" fill="#B57F53"/>
      <rect x="7" y="7" width="6" height="3" fill="#CE9A6D"/>
      <rect x="10" y="8" width="2" height="1" fill="#684D38"/>
      <rect x="16" y="5" width="1" height="2" fill="#FFFBF5"/>
      <rect x="18" y="5" width="1" height="2" fill="#FFFBF5"/>
      <rect x="15" y="7" width="5" height="3" fill="#FFFBF5"/>
      <rect x="16" y="8" width="2" height="1" fill="#8C7B6C"/>
      <rect x="5" y="9" width="17" height="4" fill="#C4D4DF"/>
      <rect x="6" y="9" width="15" height="1" fill="#DCE7EF"/>
      <rect x="7" y="11" width="3" height="1" fill="#B3C6D4"/>
      <rect x="14" y="11" width="4" height="1" fill="#B3C6D4"/>
    </g>
    <text x="13" y="5.5" font-size="4.4" fill="#7D98AA" class="px-z1" font-family="monospace">z</text>
    <text x="19" y="4.5" font-size="5.4" fill="#7D98AA" class="px-z2" font-family="monospace">Z</text>
  </svg>`;
}

function seasonalTrinketSvg(date = new Date()) {
  const m = date.getMonth() + 1;
  const d = date.getDate();
  // Birthdays (5.20 also 520, 5.26, 11.30): pixel birthday cake with flickering candle & floating heart
  const isBirthday = (m === 5 && (d === 20 || d === 26)) || (m === 11 && d === 30);
  if (isBirthday) {
    const label = m === 5 && d === 20 ? '5.20 生日与 520 快乐 · 像素小蛋糕' : '生日快乐 · 像素小蛋糕';
    return {
      label,
      svg: `<svg width="36" height="40" viewBox="0 0 18 20" xmlns="http://www.w3.org/2000/svg">
        <rect x="8" y="2" width="2" height="2" fill="#F2C86B" class="px-twinkle-1"/>
        <rect x="8" y="4" width="2" height="3" fill="#FFFDF9"/>
        <rect x="5" y="7" width="8" height="2" fill="#E5A6AE"/>
        <rect x="4" y="9" width="10" height="4" fill="#FFF8EE"/>
        <rect x="4" y="13" width="10" height="4" fill="#E5CDD0"/>
        <rect x="6" y="11" width="1" height="1" fill="#C4D4DF" class="px-twinkle-2"/>
        <rect x="9" y="11" width="1" height="1" fill="#E5A6AE" class="px-twinkle-3"/>
        <rect x="11" y="11" width="1" height="1" fill="#C4D4DF" class="px-twinkle-1"/>
        <rect x="3" y="17" width="12" height="1" fill="#D6C4B0"/>
        <g class="px-heart" fill="#E19DA6">
          <rect x="13" y="3" width="1" height="1"/><rect x="15" y="3" width="1" height="1"/>
          <rect x="13" y="4" width="3" height="1"/><rect x="14" y="5" width="1" height="1"/>
        </g>
      </svg>`
    };
  }
  // Monthly anniversary on the 5th of every month: pixel glowing love envelope / silver ring heart!
  if (d === 5) {
    return {
      label: '每月 5 号纪念日快乐 · 小屋纪念日摆件',
      svg: `<svg width="36" height="40" viewBox="0 0 18 20" xmlns="http://www.w3.org/2000/svg">
        <g class="px-heart" fill="#E19DA6">
          <rect x="7" y="2" width="1" height="1"/><rect x="10" y="2" width="1" height="1"/>
          <rect x="6" y="3" width="6" height="1"/><rect x="7" y="4" width="4" height="1"/><rect x="8" y="5" width="2" height="1"/>
        </g>
        <rect x="3" y="8" width="12" height="9" fill="#FFFBF4"/>
        <rect x="3" y="8" width="12" height="1" fill="#D9C7B4"/>
        <rect x="3" y="16" width="12" height="1" fill="#D9C7B4"/>
        <rect x="4" y="9" width="2" height="1" fill="#DFCEBC"/>
        <rect x="12" y="9" width="2" height="1" fill="#DFCEBC"/>
        <rect x="6" y="10" width="2" height="1" fill="#DFCEBC"/>
        <rect x="10" y="10" width="2" height="1" fill="#DFCEBC"/>
        <rect x="7" y="11" width="4" height="4" fill="#9BB6C7"/>
        <rect x="8" y="12" width="2" height="2" fill="#DCE8F0" class="px-twinkle-1"/>
      </svg>`
    };
  }
  // December Christmas season: twinkling pixel Christmas tree with tiny falling snow!
  if (m === 12 && d <= 26) {
    return {
      label: '十二月像素圣诞树',
      svg: `<svg width="36" height="40" viewBox="0 0 18 20" xmlns="http://www.w3.org/2000/svg">
        <rect x="2" y="3" width="1" height="1" fill="#DCE8F0" class="px-snow"/>
        <rect x="15" y="6" width="1" height="1" fill="#DCE8F0" class="px-snow" style="animation-delay:1.4s"/>
        <rect x="8" y="1" width="2" height="2" fill="#E8C16F" class="px-twinkle-1"/>
        <rect x="8" y="3" width="2" height="2" fill="#6F8E75"/>
        <rect x="7" y="5" width="4" height="2" fill="#64836B"/>
        <rect x="6" y="7" width="6" height="2" fill="#5D7C64"/>
        <rect x="5" y="9" width="8" height="2" fill="#55745C"/>
        <rect x="4" y="11" width="10" height="2" fill="#4D6B54"/>
        <rect x="3" y="13" width="12" height="2" fill="#47634D"/>
        <rect x="8" y="15" width="2" height="3" fill="#8C6B50"/>
        <rect x="6" y="18" width="6" height="1" fill="#DFD0BF"/>
        <rect x="8" y="6" width="1" height="1" fill="#E5A6AE" class="px-twinkle-2"/>
        <rect x="10" y="9" width="1" height="1" fill="#C4D4DF" class="px-twinkle-3"/>
        <rect x="6" y="10" width="1" height="1" fill="#F0CF82" class="px-twinkle-1"/>
        <rect x="11" y="13" width="1" height="1" fill="#E5A6AE" class="px-twinkle-1"/>
        <rect x="7" y="13" width="1" height="1" fill="#C4D4DF" class="px-twinkle-2"/>
      </svg>`
    };
  }
  // Lunar New Year window: softly swaying pixel red lantern
  if ((m === 1 && d >= 20) || (m === 2 && d <= 20)) {
    return {
      label: '新春像素小红灯笼',
      svg: `<svg width="36" height="40" viewBox="0 0 18 20" xmlns="http://www.w3.org/2000/svg">
        <g class="px-lantern">
          <rect x="8" y="1" width="2" height="3" fill="#B49A7D"/>
          <rect x="7" y="4" width="4" height="1" fill="#D8B372"/>
          <rect x="5" y="5" width="8" height="7" fill="#C9645F"/>
          <rect x="6" y="6" width="6" height="5" fill="#D9756E"/>
          <rect x="8" y="7" width="2" height="3" fill="#F5D896" class="px-twinkle-1"/>
          <rect x="7" y="12" width="4" height="1" fill="#D8B372"/>
          <rect x="8" y="13" width="2" height="4" fill="#C9645F"/>
        </g>
      </svg>`
    };
  }
  // Ordinary days: steaming pixel porcelain teacup
  return {
    label: '冒热气的像素小茶杯',
    svg: `<svg width="36" height="40" viewBox="0 0 18 20" xmlns="http://www.w3.org/2000/svg">
      <rect x="6" y="4" width="1" height="3" fill="#CFC4B6" class="px-steam"/>
      <rect x="10" y="3" width="1" height="3" fill="#CFC4B6" class="px-steam" style="animation-delay:.9s"/>
      <rect x="4" y="9" width="9" height="1" fill="#9BB5C5"/>
      <rect x="4" y="10" width="9" height="6" fill="#FFFBF4"/>
      <rect x="13" y="11" width="2" height="3" fill="#E8DDD0"/>
      <rect x="13" y="12" width="1" height="1" fill="#F6F0E6"/>
      <rect x="5" y="16" width="7" height="1" fill="#DFD2C2"/>
      <rect x="3" y="17" width="11" height="1" fill="#D6C6B4"/>
    </svg>`
  };
}

function paintHallwayMood() {
  const now = new Date();
  const slot = currentSlot(now);
  const line = document.getElementById('hallway-mood-line');
  const clock = document.getElementById('hallway-mood-clock');
  const critters = document.getElementById('hallway-critters');
  if (line) line.textContent = HALLWAY_COPY[slot];
  if (clock) {
    clock.textContent = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  }
  if (critters) critters.innerHTML = pixelCrittersSvg(slot);
}

const trinketBtn = document.getElementById('seasonal-trinket');
if (trinketBtn) {
  const trinket = seasonalTrinketSvg();
  trinketBtn.innerHTML = trinket.svg;
  trinketBtn.title = trinket.label;
  trinketBtn.setAttribute('aria-label', trinket.label);
  trinketBtn.onclick = () => {
    trinketBtn.classList.remove('is-celebrating');
    void trinketBtn.offsetWidth;
    trinketBtn.classList.add('is-celebrating');
  };
}

paintHallwayMood();
setInterval(paintHallwayMood, 60_000);

// Load Adrian's alarm state so the doorway crescent moon ONLY appears when an alarm is scheduled
let adrianAlarmAt = null;

function applyDoorwayAlarm(nextWakeAt) {
  adrianAlarmAt = nextWakeAt || null;
  if (!doorwayMoon || !doorwayTime) return;
  if (!adrianAlarmAt) {
    doorwayMoon.hidden = true;
    doorwayTime.textContent = '';
    return;
  }
  const date = new Date(adrianAlarmAt);
  const clock = Number.isNaN(date.getTime()) ? '' :
    new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  doorwayTime.textContent = clock;
  doorwayMoon.hidden = false;
}

try {
  const cached = JSON.parse(sessionStorage.getItem('haven.alarm.cache.' + thread) || 'null');
  if (cached?.hasAlarm && cached.nextWakeAt) applyDoorwayAlarm(cached.nextWakeAt);
} catch {}

if (document.documentElement.dataset.chatStore === 'gateway') {
  fetch('/app/wake?thread=' + encodeURIComponent(thread), { cache: 'no-store', credentials: 'same-origin' })
    .then(res => res.ok ? res.json() : null)
    .then(data => { if (data) applyDoorwayAlarm(data.nextWakeAt); })
    .catch(() => {});
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let selected = null;
let navigation;

function closeDoor() {
  clearTimeout(navigation);
  if (!selected) return;
  selected.classList.remove('is-open');
  if (selected.matches('button')) selected.setAttribute('aria-pressed', 'false');
  selected = null;
}

doors.addEventListener('click', async event => {
  const door = event.target.closest('.room-door');
  if (!door || event.defaultPrevented) return;
  const link = door.matches('a');
  if (link && (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || reducedMotion.matches)) return;
  if (link) event.preventDefault();
  if (door === selected) {
    if (!link) closeDoor();
    return;
  }
  closeDoor();
  selected = door;

  const frame = door.querySelector('.open-frame');
  if (!frame.complete) {
    // A slow or missing illustration must never block the real room link.
    const ready = frame.decode().catch(() => {});
    if (link) await Promise.race([ready, new Promise(resolve => setTimeout(resolve, 250))]);
    else await ready;
    if (selected !== door) return;
  }
  if (!frame.naturalWidth) {
    closeDoor();
    if (link) location.assign(door.href);
    return;
  }
  door.classList.add('is-open');
  const showMoonDrop = door === adrianDoor && Boolean(adrianAlarmAt);
  if (link) navigation = setTimeout(() => location.assign(door.href), showMoonDrop ? 760 : 320);
  else door.setAttribute('aria-pressed', 'true');
});
window.addEventListener('pagehide', closeDoor);
window.addEventListener('pageshow', closeDoor);
