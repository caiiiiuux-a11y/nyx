const cacheMs = 10 * 60 * 1000;
let cached = null;
let cachedAt = 0;
let refresh = null;
let retryAfter = 0;
let permissionStatus = null;
let permissionQuery = null;
let refreshTimer = null;
let accessGeneration = 0;

function localContext() {
  return {
    timestamp: new Date().toISOString(),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone
  };
}

function usableLocation() {
  return Boolean(globalThis.window?.isSecureContext && globalThis.navigator?.geolocation?.getCurrentPosition);
}

async function requestSurroundings(path, location) {
  if (path !== 'environment') throw new Error('Unknown device context endpoint');
  const response = await fetch('/app/environment', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(location)
  });
  if (!response.ok) throw new Error('Environment lookup failed');
  return response.json();
}

function clearCache() {
  accessGeneration++;
  cached = null;
  cachedAt = 0;
  clearTimeout(refreshTimer);
  refreshTimer = null;
}

function scheduleGrantedRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = null;
  if (permissionStatus?.state !== 'granted' || !cached) return;
  const delay = Math.max(0, cachedAt + cacheMs - Date.now());
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (permissionStatus?.state === 'granted') startWarmup(requestSurroundings);
  }, delay);
}

function watchPermission(status) {
  if (permissionStatus === status) return;
  permissionStatus = status;
  status.onchange = () => {
    if (status.state !== 'granted') {
      clearCache();
      retryAfter = status.state === 'denied' ? Date.now() + cacheMs : 0;
      return;
    }
    retryAfter = 0;
    if (!cached || Date.now() - cachedAt >= cacheMs) startWarmup(requestSurroundings);
  };
  if (status.state !== 'granted') clearCache();
}

async function readPermission() {
  if (permissionStatus) return permissionStatus.state;
  if (permissionQuery) return permissionQuery;
  if (typeof navigator?.permissions?.query !== 'function') return null;
  permissionQuery = navigator.permissions.query({ name: 'geolocation' }).then(status => {
    watchPermission(status);
    return status.state;
  }).catch(() => null).finally(() => { permissionQuery = null; });
  return permissionQuery;
}

function startWarmup(request) {
  if (refresh || !usableLocation() || Date.now() < retryAfter || permissionStatus?.state === 'denied') return;
  const generation = accessGeneration;
  refresh = new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      retryAfter = Date.now() + 60_000;
      finish(null);
    }, 8_500);
    try {
      navigator.geolocation.getCurrentPosition(position => finish(position?.coords), error => {
        clearCache();
        retryAfter = Date.now() + (error?.code === 1 ? cacheMs : 60_000);
        finish(null);
      }, { enableHighAccuracy: false, timeout: 8_000, maximumAge: 0 });
    } catch {
      retryAfter = Date.now() + 60_000;
      finish(null);
    }
  }).then(async coords => {
    if (generation !== accessGeneration || permissionStatus?.state === 'denied') return;
    if (!coords || !Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude) ||
        Math.abs(coords.latitude) > 90 || Math.abs(coords.longitude) > 180) return;
    const location = { latitude: Number(coords.latitude.toFixed(2)), longitude: Number(coords.longitude.toFixed(2)) };
    cached = location;
    cachedAt = Date.now();
    retryAfter = 0;
    scheduleGrantedRefresh();
    try {
      const surroundings = await request('environment', location);
      if (generation === accessGeneration && permissionStatus?.state !== 'denied' && surroundings &&
          typeof surroundings === 'object' && cached === location) {
        cached = { ...location, ...surroundings };
      }
    } catch { /* Keep the fresh position if city or weather lookup is unavailable. */ }
  }).finally(() => { refresh = null; });
}

// Called from the page after it is open. Permissions.query never opens the
// location prompt; only an already-granted permission may warm at this stage.
export async function prewarmDeviceContext() {
  if (!usableLocation()) return false;
  const state = await readPermission();
  if (state === 'denied') {
    clearCache();
    return false;
  }
  if (state !== 'granted') return false;
  if (!cached || Date.now() - cachedAt >= cacheMs) startWarmup(requestSurroundings);
  return true;
}

// Called synchronously from an explicit send. It returns a frozen snapshot with
// the browser's current time and only an already-warmed location; a new
// permission prompt/lookup runs in the background and can serve the next turn.
export function captureDeviceContext(request = requestSurroundings) {
  const context = localContext();
  if (permissionStatus?.state === 'denied') clearCache();
  if (cached && Date.now() - cachedAt < cacheMs) Object.assign(context, cached);
  const locationPending = usableLocation() && !Object.hasOwn(context, 'latitude') &&
    permissionStatus?.state !== 'denied' && Date.now() >= retryAfter;
  if (locationPending) Object.defineProperty(context, 'locationPending', { value: true, enumerable: false });
  const snapshot = Object.freeze(context);
  if (usableLocation() && (!cached || Date.now() - cachedAt >= cacheMs)) startWarmup(request);
  return snapshot;
}
