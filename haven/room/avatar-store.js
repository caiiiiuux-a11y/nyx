export const AVATAR_PEOPLE = {
  adrian: { name: 'Adrian', animal: '小鹿', image: '/room/assets/pin-fawn.png' },
  iris: { name: 'Iris', animal: '白兔', image: '/room/assets/pin-rabbit.png' }
};

const storageKey = person => 'haven.room.avatar.' + person;

export function readSavedAvatar(person) {
  try {
    const data = localStorage.getItem(storageKey(person));
    return data?.startsWith('data:image/jpeg;base64,') ? data : null;
  } catch {
    return null;
  }
}

export function paintAvatar(img, person, saved = readSavedAvatar(person)) {
  if (!img || !AVATAR_PEOPLE[person]) return;
  img.src = saved || AVATAR_PEOPLE[person].image;
  img.classList.toggle('custom-portrait', Boolean(saved));
}

export function resetAvatar(person) {
  localStorage.removeItem(storageKey(person));
  return null;
}

export async function saveAvatarFile(person, file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d');
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    ctx.fillStyle = '#faf2e9';
    ctx.fillRect(0, 0, 256, 256);
    ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
    const data = canvas.toDataURL('image/jpeg', 0.85);
    localStorage.setItem(storageKey(person), data);
    return data;
  } finally {
    URL.revokeObjectURL(url);
  }
}
