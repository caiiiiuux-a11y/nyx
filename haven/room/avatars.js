import { paintAvatar, readSavedAvatar } from './avatar-store.js';

const visible = document.getElementById('show-avatars');

try {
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
  paintAvatar(image, person);
  badge.append(image);
  return badge;
}

window.addEventListener('storage', event => {
  for (const person of ['adrian', 'iris']) {
    if (event.key !== null && event.key !== 'haven.room.avatar.' + person) continue;
    const saved = readSavedAvatar(person);
    for (const img of document.querySelectorAll('.chat-avatar[data-person="' + person + '"] img')) paintAvatar(img, person, saved);
  }
});
