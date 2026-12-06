// Clicking the extension toolbar icon toggles the panel on Gemini, or opens Gemini in a new tab
chrome.action.onClicked.addListener(async (tab) => {
  if (tab && tab.id && tab.url && tab.url.startsWith('https://gemini.google.com/')) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_GBB_PANEL' });
      return;
    } catch {
      // Content script not yet injected on an old tab -> reload it
      chrome.tabs.reload(tab.id);
      return;
    }
  }
  chrome.tabs.create({ url: 'https://gemini.google.com/app' });
});

// CORS-free full-resolution image fetcher for Gemini generated images
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'FETCH_IMAGE_BASE64') return false;

  (async () => {
    const candidates = buildFullResCandidates(msg.url);
    let lastErr = 'Unknown fetch error';

    for (const candidateUrl of candidates) {
      try {
        const res = await fetch(candidateUrl, { credentials: 'include' });
        if (!res.ok) {
          lastErr = `HTTP ${res.status}`;
          continue;
        }
        const blob = await res.blob();
        if (!blob || blob.size < 1024) {
          lastErr = 'Empty or tiny image blob';
          continue;
        }
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        sendResponse({
          ok: true,
          mimeType: blob.type || 'image/png',
          base64: btoa(binary),
          url: candidateUrl,
        });
        return;
      } catch (err) {
        lastErr = err && err.message ? err.message : String(err);
      }
    }

    sendResponse({ ok: false, error: lastErr });
  })();

  return true; // keep message channel open for async response
});

function buildFullResCandidates(rawUrl) {
  if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
    return [rawUrl];
  }
  const out = [];
  // Upgrade Googleusercontent sizing suffix (e.g., =s512, =w800-h800) to =s0 original resolution
  if (/googleusercontent\.com|ggpht\.com/i.test(rawUrl)) {
    const upgraded = rawUrl.replace(/=([swh]\d+[^?#]*)$/i, '=s0');
    if (upgraded !== rawUrl) out.push(upgraded);
    if (!/=s0$/i.test(rawUrl) && !rawUrl.includes('=')) {
      out.push(`${rawUrl}=s0`);
    }
  }
  out.push(rawUrl);
  return [...new Set(out)];
}
