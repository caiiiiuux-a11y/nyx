export async function captureDeviceContext(request) {
  const timestamp = new Date().toISOString();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const context = { timestamp, zone };
  if (!window.isSecureContext || !navigator.geolocation) return context;
  const coords = await new Promise(resolve => {
    const finish = value => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish(null), 4500);
    navigator.geolocation.getCurrentPosition(p => finish(p.coords), () => finish(null),
      { enableHighAccuracy: false, timeout: 4000, maximumAge: 60000 });
  });
  if (!coords) return context;
  const latitude = Number(coords.latitude.toFixed(2)), longitude = Number(coords.longitude.toFixed(2));
  Object.assign(context, { latitude, longitude });
  try { Object.assign(context, await request('environment', { latitude, longitude })); } catch { /* Time and position still apply. */ }
  return context;
}
