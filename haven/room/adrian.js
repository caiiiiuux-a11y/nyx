import { windowLocation } from './window-location.js';

const wakeEntry = document.getElementById('wake-entry');
const wakeUrl = new URL(wakeEntry.href);
const thread = windowLocation('haven.gateway.last-window.v1').id;
wakeUrl.searchParams.set('thread', thread);
wakeEntry.href = wakeUrl.href;
document.querySelector('.hallway-back').href += '?' + new URLSearchParams({ thread });

const drawer = document.getElementById('drawer');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let navigation;

drawer.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
      event.shiftKey || event.altKey || reducedMotion.matches) return;
  event.preventDefault();
  if (navigation !== undefined) return;
  drawer.classList.add('is-opening');
  navigation = setTimeout(() => location.assign(drawer.href), 240);
});

window.addEventListener('pagehide', () => {
  clearTimeout(navigation);
  navigation = undefined;
  drawer.classList.remove('is-opening');
});
