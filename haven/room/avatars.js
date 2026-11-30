import { paintAvatar, readSavedAvatar } from './avatar-store.js';

const visible = document.getElementById('show-avatars');
const saved = new Map();

try {
  for (const person of ['adrian', 'iris']) {
    const data = readSavedAvatar(person);
    if (data) saved.set(person, data);
  }
  // Existing users may already have opted out of the original deer marker.
  visible.checked = localStorage.getItem('haven.room.deer') !== 'off';
} catch { /* Browsers with storage disabled can still use the preview. */ }

document.body.classList.toggle('hide-avatars', !visible.checked);
visible.onchange = () => {
  document.body.classList.toggle('hide-avatars', !visible.checked);
  try { localStorage.setItem('haven.room.deer', visible.checked ? 'on' : 'off'); } catch {}
};

// Display-only avatar badge in chat. Adrian's avatar is edited on his Profile page; Iris's in Other.
export function avatarButton(person) {
  const badge = document.createElement('span');
  badge.className = 'chat-avatar';
  badge.dataset.person = person;
  badge.setAttribute('aria-hidden', 'true');
  const image = document.createElement('img');
  image.alt = '';
  paintAvatar(image, person, saved.get(person) ?? null);
  badge.append(image);
  return badge;
}
