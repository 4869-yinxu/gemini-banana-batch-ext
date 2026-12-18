chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  const url = tab.url || '';
  if (!url.startsWith('https://gemini.google.com/')) {
    await chrome.tabs.create({ url: 'https://gemini.google.com/app' });
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_GBB_PANEL' });
  } catch {
    // Content script not ready yet
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'FETCH_IMAGE_BASE64' || !msg.url) return;
  (async () => {
    try {
      let resp;
      try {
        resp = await fetch(msg.url, { credentials: 'include' });
      } catch {
        resp = await fetch(msg.url);
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const mimeType = resp.headers.get('content-type') || 'image/png';
      sendResponse({ ok: true, base64: btoa(bin), mimeType });
    } catch (err) {
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  })();
  return true;
});
