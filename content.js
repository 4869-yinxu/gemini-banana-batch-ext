(() => {
  'use strict';

  const STORAGE_PRESETS_KEY = 'gbb_custom_presets_v1';
  const STORAGE_SETTINGS_KEY = 'gbb_settings_v1';
  const STORAGE_LAST_TASK_KEY = 'gbb_last_task_v1';
  const IDB_NAME = 'gbb_persist_db_v1';
  const IDB_STORE = 'kv';
  const POLL_MS = 700;
  const TIMEOUT_MS = 10 * 60 * 1000;
  const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;

  const STATE = {
    sources: [], // [{ id, label, files: [{ file, baseName, folderName }] }]
    outputDirHandle: null,
    presets: [],
    activePresetId: '',
    queue: [],
    failedTasks: [], // [{ id, file, baseName, prompt, targetFilename, error, failedAt }]
    running: false,
    paused: false,
    stopRequested: false,
    ui: null,
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const naturalCompare = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

  function sanitizeFilename(name) {
    let clean = String(name || 'output')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/g, '')
      .trim() || 'output';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(clean)) {
      clean = `_${clean}`;
    }
    return clean;
  }

  function stripExt(filename) {
    return String(filename || '').replace(/\.[^.]+$/, '');
  }

  // ---------- Storage (Presets & Settings) ----------
  async function loadPresetsAndSettings() {
    const res = await chrome.storage.local.get([STORAGE_PRESETS_KEY, STORAGE_SETTINGS_KEY]);
    const savedPresets = Array.isArray(res[STORAGE_PRESETS_KEY]) && res[STORAGE_PRESETS_KEY].length
      ? res[STORAGE_PRESETS_KEY]
      : window.GBB_DEFAULT_PRESETS;
    STATE.presets = savedPresets.map((p) => ({ ...p, prompts: [...p.prompts] }));
    // Ensure newly added built-in presets appear without overwriting user's existing presets
    for (const def of window.GBB_DEFAULT_PRESETS) {
      if (!STATE.presets.some((p) => p.id === def.id)) {
        STATE.presets.push({ ...def, prompts: [...def.prompts] });
      }
    }
    const settings = res[STORAGE_SETTINGS_KEY] || {};
    STATE.activePresetId = settings.activePresetId || STATE.presets[0]?.id || '';
    return settings;
  }

  async function savePresets() {
    await chrome.storage.local.set({ [STORAGE_PRESETS_KEY]: STATE.presets });
  }

  async function saveSettings(patch) {
    const cur = (await chrome.storage.local.get([STORAGE_SETTINGS_KEY]))[STORAGE_SETTINGS_KEY] || {};
    await chrome.storage.local.set({ [STORAGE_SETTINGS_KEY]: { ...cur, ...patch } });
  }

  // ---------- IndexedDB Persistence (Files, Paths, DirHandles) ----------
  function openIDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(key) {
    try {
      const db = await openIDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return undefined;
    }
  }

  async function idbSet(key, val) {
    try {
      const db = await openIDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // Ignore quota errors gracefully
    }
  }

  async function persistSources() {
    await idbSet('saved_sources', STATE.sources);
  }

  async function saveLastTaskInfo(info) {
    await chrome.storage.local.set({ [STORAGE_LAST_TASK_KEY]: info });
    renderLastTaskInfo(info);
  }

  async function loadLastTaskInfo() {
    const res = await chrome.storage.local.get([STORAGE_LAST_TASK_KEY]);
    return res[STORAGE_LAST_TASK_KEY] || null;
  }

  // ---------- Folder / File Reading ----------
  async function collectImagesFromDir(dirHandle, folderLabel) {
    const found = [];
    async function walk(handle, relDir) {
      for await (const entry of handle.values()) {
        if (entry.kind === 'file' && IMAGE_EXT_RE.test(entry.name)) {
          const file = await entry.getFile();
          const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
          found.push({
            file,
            baseName: stripExt(entry.name),
            folderName: relDir.split('/').pop() || folderLabel,
            relPath,
          });
        } else if (entry.kind === 'directory') {
          await walk(entry, relDir ? `${relDir}/${entry.name}` : entry.name);
        }
      }
    }
    await walk(dirHandle, folderLabel);
    found.sort((a, b) => naturalCompare(a.relPath, b.relPath));
    return found;
  }

  async function addInputFolder() {
    if (!window.showDirectoryPicker) {
      setStatus('当前浏览器不支持 showDirectoryPicker，请使用最新版 Chrome', 'error');
      return;
    }
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      const items = await collectImagesFromDir(dirHandle, dirHandle.name);
      if (!items.length) {
        setStatus(`文件夹「${dirHandle.name}」中没有找到图片`, 'warn');
        return;
      }
      STATE.sources.push({
        id: `dir-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        label: `📁 ${dirHandle.name}`,
        files: items,
      });
      await persistSources();
      renderSources();
      setStatus(`已添加文件夹「${dirHandle.name}」（${items.length} 张图，已保存）`, 'ok');
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        setStatus(`读取文件夹失败: ${err.message}`, 'error');
      }
    }
  }

  function addLooseFiles(fileList) {
    const imgs = Array.from(fileList || []).filter((f) => IMAGE_EXT_RE.test(f.name));
    if (!imgs.length) return;
    imgs.sort((a, b) => naturalCompare(a.name, b.name));
    STATE.sources.push({
      id: `files-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      label: `🖼️ 散选图片`,
      files: imgs.map((file) => ({
        file,
        baseName: stripExt(file.name),
        folderName: 'selected',
        relPath: file.webkitRelativePath || file.name,
      })),
    });
    persistSources();
    renderSources();
    setStatus(`已添加 ${imgs.length} 张图片（已保存）`, 'ok');
  }

  async function ensureOutputPermission() {
    if (!STATE.outputDirHandle) return false;
    try {
      const perm = await STATE.outputDirHandle.queryPermission({ mode: 'readwrite' });
      if (perm === 'granted') return true;
      const req = await STATE.outputDirHandle.requestPermission({ mode: 'readwrite' });
      return req === 'granted';
    } catch {
      return false;
    }
  }

  async function pickOutputFolder() {
    if (!window.showDirectoryPicker) {
      setStatus('当前浏览器不支持 showDirectoryPicker', 'error');
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      STATE.outputDirHandle = handle;
      await idbSet('saved_output_handle', handle);
      STATE.ui.outDirLabel.textContent = `📂 ${handle.name}`;
      setStatus(`输出目录已锁定：${handle.name}`, 'ok');
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        setStatus(`选择输出目录失败: ${err.message}`, 'error');
      }
    }
  }

  async function fileExistsInOutputDir(filename) {
    if (!STATE.outputDirHandle) return false;
    try {
      await STATE.outputDirHandle.getFileHandle(filename, { create: false });
      return true;
    } catch {
      return false;
    }
  }

  async function getMaxNumberInOutputDir() {
    if (!STATE.outputDirHandle) return 0;
    let maxNum = 0;
    try {
      for await (const entry of STATE.outputDirHandle.values()) {
        if (entry.kind !== 'file') continue;
        const m = entry.name.match(/^(\d+)\.[a-z0-9]+$/i);
        if (m) {
          const n = parseInt(m[1], 10);
          if (n > maxNum) maxNum = n;
        }
      }
    } catch {
      return 0;
    }
    return maxNum;
  }

  async function writeBlobToOutputDir(filename, blob) {
    if (!STATE.outputDirHandle) throw new Error('尚未选择输出文件夹');
    const fileHandle = await STATE.outputDirHandle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
  }

  // ---------- Image Fetch + Exact 3:2 Canvas PNG Conversion ----------
  async function fetchImageBlob(url) {
    const resp = await chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_BASE64', url });
    if (resp && resp.ok && resp.base64) {
      const bin = atob(resp.base64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      return new Blob([arr], { type: resp.mimeType || 'image/png' });
    }
    // Fallback direct fetch (e.g., blob: or data: URLs)
    const direct = await fetch(url);
    if (!direct.ok) throw new Error(resp?.error || `HTTP ${direct.status}`);
    return await direct.blob();
  }

  async function convertBlobToExact3x2Png(blob) {
    const bitmap = await createImageBitmap(blob);
    const w = bitmap.width;
    const h = bitmap.height;
    const targetW = Math.round(h * 1.5);
    const canvas = document.createElement('canvas');

    if (Math.abs(w - targetW) <= 24) {
      // Pad with edge pixel color if slightly narrower, or minimal center-crop if slightly wider
      canvas.width = targetW;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (w < targetW) {
        const pl = Math.floor((targetW - w) / 2);
        const pr = targetW - w - pl;
        ctx.drawImage(bitmap, 0, 0);
        // Replicate left/right 1px edge strips cleanly
        ctx.drawImage(bitmap, 0, 0, 1, h, 0, 0, pl, h);
        ctx.drawImage(bitmap, w - 1, 0, 1, h, pl + w, 0, pr, h);
      } else {
        const cl = Math.floor((w - targetW) / 2);
        ctx.drawImage(bitmap, cl, 0, targetW, h, 0, 0, targetW, h);
      }
    } else {
      // If aspect ratio differs significantly (e.g. 1:1), do NOT aggressively crop away motifs; save original ratio
      bitmap.close();
      return blob;
    }

    bitmap.close();
    return await new Promise((resolve, reject) => {
      canvas.toBlob((outBlob) => {
        if (outBlob) resolve(outBlob);
        else reject(new Error('Canvas PNG export failed'));
      }, 'image/png');
    });
  }

  // ---------- Gemini Web DOM Automation ----------
  function visible(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function insidePanel(el) {
    return !!(STATE.ui && STATE.ui.panel && STATE.ui.panel.contains(el));
  }

  function findComposer() {
    const selectors = ['textarea', '[contenteditable="true"]', '[role="textbox"]'];
    const nodes = selectors
      .flatMap((s) => Array.from(document.querySelectorAll(s)))
      .filter((n) => visible(n) && !insidePanel(n));
    if (!nodes.length) return null;
    nodes.sort((a, b) => Math.abs(window.innerHeight - a.getBoundingClientRect().bottom) - Math.abs(window.innerHeight - b.getBoundingClientRect().bottom));
    return nodes[0];
  }

  function setComposerText(text) {
    const el = findComposer();
    if (!el) throw new Error('未找到 Gemini 输入框');
    el.focus();
    if ('value' in el) {
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      if (desc && typeof desc.set === 'function') desc.set.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  function findFileInput() {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter((i) => !insidePanel(i));
    if (!inputs.length) return null;
    return inputs.find((i) => (i.getAttribute('accept') || '').toLowerCase().includes('image')) || inputs[0];
  }

  function findAttachmentPreviews() {
    return Array.from(document.querySelectorAll('img')).filter((img) => {
      if (!visible(img) || insidePanel(img)) return false;
      const r = img.getBoundingClientRect();
      return r.width >= 24 && r.height >= 24 && r.width <= 240 && r.height <= 240 && r.bottom >= window.innerHeight * 0.45 && !!(img.currentSrc || img.src);
    });
  }

  async function attachFiles(files) {
    const fileList = Array.isArray(files) ? files : [files];
    // Close any accidentally opened image preview lightbox first
    if (document.querySelector('[aria-label*="close" i][role="button"], .image-viewer, .lightbox')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
      await sleep(200);
    }

    const dt = new DataTransfer();
    for (const file of fileList) {
      dt.items.add(file);
    }

    const input = findFileInput();
    if (input) {
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // Paste directly into composer first to avoid clicking any unrelated '+'/image button
      const composer = findComposer();
      if (!composer) throw new Error('未找到输入框或上传入口');
      composer.focus();
      let ev;
      try {
        ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      } catch {
        ev = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', { value: dt });
      }
      composer.dispatchEvent(ev);
    }

    // Wait for upload preview thumbnails for all attached files
    const waitMs = 12000 + Math.max(0, fileList.length - 1) * 4000;
    const start = Date.now();
    while (Date.now() - start < waitMs) {
      const previews = findAttachmentPreviews().filter((i) => i.naturalWidth > 0);
      if (previews.length >= fileList.length) {
        await sleep(700 + Math.max(0, fileList.length - 1) * 200);
        return;
      }
      await sleep(250);
    }
    await sleep(1000);
  }

  function findSendButton() {
    const buttons = Array.from(document.querySelectorAll('button')).filter((b) => visible(b) && !insidePanel(b));
    const re = /(发送|send|submit|run|生成|提交)/i;
    const direct = buttons.find((b) => re.test([b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent].filter(Boolean).join(' ')));
    if (direct) return direct;
    const comp = findComposer();
    if (!comp) return null;
    const cr = comp.getBoundingClientRect();
    buttons.sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return (Math.abs(ar.left - cr.right) + Math.abs(ar.top - cr.bottom)) - (Math.abs(br.left - cr.right) + Math.abs(br.top - cr.bottom));
    });
    return buttons[0] || null;
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    const aria = btn.getAttribute('aria-disabled');
    return aria !== 'true';
  }

  async function waitAndClickSend(timeoutMs = 18000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (STATE.stopRequested) throw new Error('任务已手动停止');
      const btn = findSendButton();
      if (btn && isButtonEnabled(btn)) {
        btn.click();
        return;
      }
      await sleep(300);
    }
    throw new Error('发送按钮超时未就绪（图片可能仍在上传中）');
  }

  function isGeminiBusy() {
    const buttons = Array.from(document.querySelectorAll('button')).filter((b) => visible(b) && !insidePanel(b));
    const re = /(停止|stop|取消|cancel|中断|终止|生成中|正在生成)/i;
    if (buttons.some((b) => re.test([b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent].filter(Boolean).join(' ')))) {
      return true;
    }
    const spinners = Array.from(document.querySelectorAll('mat-progress-spinner, [role="progressbar"], .image-generation-placeholder')).filter((el) => visible(el) && !insidePanel(el));
    return spinners.length > 0;
  }

  function isUserUploadedImg(img) {
    if (!img) return false;
    // Images inside a model response / generated-image container are never user uploads
    if (img.closest('generated-image, single-image, model-response, [data-message-author-role="model"]')) {
      return false;
    }
    // Never treat the user's own uploaded image in user-query or composer preview as a generated output
    if (img.closest('user-query, user-query-content, [data-message-author-role="user"], .user-query-container, .query-content, .file-preview, .attachment-preview')) {
      return true;
    }
    const src = img.currentSrc || img.src || '';
    if (src.startsWith('blob:')) return true;
    return false;
  }

  function getGeneratedImages() {
    return Array.from(document.querySelectorAll('img')).filter((img) => {
      if (insidePanel(img)) return false;
      if (isUserUploadedImg(img)) return false;
      const src = img.currentSrc || img.src || '';
      if (!src) return false;
      const inModel = !!img.closest('generated-image, single-image, model-response, [data-message-author-role="model"]');
      const style = window.getComputedStyle(img);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const r = img.getBoundingClientRect();
      if (r.width < 80 || r.height < 80) return false;
      if (!img.complete) return false;
      if (img.naturalWidth > 0 && img.naturalWidth < 128) return false;
      return inModel || (r.width >= 120 && r.height >= 120);
    });
  }

  function getModelResponses() {
    return Array.from(document.querySelectorAll('model-response, [data-message-author-role="model"], message-content'))
      .filter((el) => !insidePanel(el));
  }

  function checkQuotaExceededReply(beforeModelCount) {
    const responses = getModelResponses();
    if (responses.length <= beforeModelCount) return null;
    const latest = responses[responses.length - 1];
    const txt = (latest.textContent || '').trim();
    if (!txt) return null;
    if (/(limit resets|check your usage|usage limit|as soon as your limit|reached.*limit|达到上限|配额已用完|额度已用完|重置后)/i.test(txt)) {
      return txt.slice(0, 120);
    }
    return null;
  }

  function snapshotImages() {
    return {
      urls: new Set(getGeneratedImages().map((i) => i.currentSrc || i.src)),
      modelCount: getModelResponses().length,
    };
  }

  function newImagesSince(beforeSnap) {
    const beforeSet = beforeSnap.urls || beforeSnap;
    return getGeneratedImages()
      .map((i) => i.currentSrc || i.src)
      .filter((src) => !beforeSet.has(src));
  }

  async function waitForReplyImages(beforeSnap, expectedCount = 1) {
    const start = Date.now();
    let sawBusy = false;
    let lastFoundAt = 0;
    let lastCount = 0;

    while (Date.now() - start < TIMEOUT_MS) {
      if (STATE.stopRequested) throw new Error('任务已手动停止');
      const quotaMsg = checkQuotaExceededReply(beforeSnap.modelCount || 0);
      if (quotaMsg) {
        throw new Error(`QUOTA_LIMIT: ${quotaMsg}`);
      }

      const busy = isGeminiBusy();
      if (busy) sawBusy = true;

      const imgs = newImagesSince(beforeSnap);
      if (imgs.length > 0) {
        if (imgs.length !== lastCount) {
          lastCount = imgs.length;
          lastFoundAt = Date.now();
        }
        // Return once expected count is reached and settled, or after extra grace wait if Gemini returned fewer images
        const settledMs = imgs.length >= expectedCount ? 1800 : 6500;
        if (!busy && Date.now() - lastFoundAt > settledMs) {
          return imgs;
        }
      } else if (sawBusy && !busy && Date.now() - start > 15000) {
        // Multi-image turns take longer; wait up to 45s (15s for 1 image) before assuming no image will render
        const graceSteps = expectedCount > 1 ? 45 : 15;
        for (let g = 0; g < graceSteps; g += 1) {
          await sleep(1000);
          if (STATE.stopRequested) throw new Error('任务已手动停止');
          const qm = checkQuotaExceededReply(beforeSnap.modelCount || 0);
          if (qm) throw new Error(`QUOTA_LIMIT: ${qm}`);
          const retryCheck = newImagesSince(beforeSnap);
          if (retryCheck.length > 0) {
            lastCount = retryCheck.length;
            lastFoundAt = Date.now();
            break;
          }
          if (isGeminiBusy()) break;
        }
        if (lastCount === 0 && !isGeminiBusy()) {
          const models = getModelResponses();
          const lastModel = models.length ? models[models.length - 1] : null;
          const lastText = lastModel ? (lastModel.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
          const diagImgs = lastModel
            ? Array.from(lastModel.querySelectorAll('img')).map((im) => {
                const r = im.getBoundingClientRect();
                const s = (im.currentSrc || im.src || '').slice(0, 24);
                return `${Math.round(r.width)}x${Math.round(r.height)}(nat:${im.naturalWidth},ok:${im.complete},${s})`;
              }).slice(0, 4).join('; ')
            : 'no-model-el';
          throw new Error(lastText ? `Gemini 未返回图片（回复: ${lastText} | img:${diagImgs}）` : `Gemini 未返回图片（img:${diagImgs}）`);
        }
      }
      await sleep(POLL_MS);
    }
    throw new Error('等待生成超时');
  }

  // ---------- Queue Builder & Runner ----------
  function formatOutputName(template, vars) {
    let out = template
      .replace(/\{name\}/g, vars.name)
      .replace(/\{i\}/g, String(vars.varIndex))
      .replace(/\{index\}/g, String(vars.globalIndex))
      .replace(/\{folder\}/g, vars.folder)
      .replace(/\{preset\}/g, vars.preset);
    out = sanitizeFilename(out);
    if (!out.toLowerCase().endsWith('.png')) out += '.png';
    return out;
  }

  async function buildQueue() {
    const allImages = STATE.sources.flatMap((s) => s.files);
    if (!allImages.length) throw new Error('请先添加至少一个包含图片的文件夹');
    if (!STATE.outputDirHandle) throw new Error('请先选择输出文件夹');

    const prompts = STATE.ui.promptBox.value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!prompts.length) throw new Error('提示词不能为空（每行一条）');

    const tpl = STATE.ui.namingInput.value.trim() || '{name}-{i}';
    const activePreset = STATE.presets.find((p) => p.id === STATE.activePresetId);
    const presetName = activePreset ? activePreset.name : 'custom';

    const autoContinue = STATE.ui.autoContinueChk.checked && tpl.includes('{index}');
    const startOffset = autoContinue ? await getMaxNumberInOutputDir() : 0;
    const doneKeysSet = new Set((await idbGet(`done_keys_${STATE.outputDirHandle.name}`)) || []);

    const tasks = [];
    const usedNames = new Set();
    let globalIdx = startOffset + 1;
    for (const imgItem of allImages) {
      for (let k = 0; k < prompts.length; k += 1) {
        let targetFilename = formatOutputName(tpl, {
          name: imgItem.baseName,
          varIndex: k + 1,
          globalIndex: globalIdx,
          folder: imgItem.folderName,
          preset: presetName,
        });
        // Prevent accidental overwrite if template lacks a unique variable (e.g. {i} with 1 prompt or duplicate names across folders)
        if (usedNames.has(targetFilename.toLowerCase())) {
          const stem = stripExt(targetFilename);
          let dup = 2;
          while (usedNames.has(`${stem}-${dup}.png`.toLowerCase())) dup += 1;
          targetFilename = `${stem}-${dup}.png`;
        }
        usedNames.add(targetFilename.toLowerCase());
        tasks.push({
          id: globalIdx,
          file: imgItem.file,
          baseName: imgItem.baseName,
          sourceKey: `${imgItem.folderName}/${imgItem.relPath || imgItem.baseName}::${k}`,
          alreadyDone: doneKeysSet.has(`${imgItem.folderName}/${imgItem.relPath || imgItem.baseName}::${k}`),
          prompt: prompts[k],
          targetFilename,
        });
        globalIdx += 1;
      }
    }
    return tasks;
  }

  function recoverFailedTasksFromLogs(lastTask) {
    if (!lastTask || !lastTask.logs || !STATE.sources.length) return [];
    const allImages = STATE.sources.flatMap((s) => s.files);
    const prompts = (STATE.ui?.promptBox?.value || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!allImages.length || !prompts.length) return [];

    // Parse lines like: [22:40:22] [失败] 27.png: Gemini 未返回图片
    const failedLines = lastTask.logs.split('\n')
      .map((line) => line.match(/\[失败\]\s+([^\s:]+\.png):\s*(.+)$/))
      .filter(Boolean);
    if (!failedLines.length) return [];

    // Infer numeric startOffset if logs have [完成]/[跳过]/[失败] N.png
    const allNumMatches = [...lastTask.logs.matchAll(/\[(?:完成|跳过|失败)\]\s+(\d+)\.png/g)]
      .map((m) => parseInt(m[1], 10));
    const minLogNum = allNumMatches.length ? Math.min(...allNumMatches) : 1;
    const totalTasks = allImages.length * prompts.length;
    const inferredOffset = minLogNum > totalTasks ? minLogNum - 1 : 0;

    const recovered = [];
    const seen = new Set();
    for (const m of failedLines) {
      const targetFilename = m[1];
      const errMsg = m[2].trim();
      if (seen.has(targetFilename)) continue;
      seen.add(targetFilename);

      let matchedImg = null;
      let matchedPrompt = prompts[0];
      const stem = stripExt(targetFilename);

      // 1) Try {name}-{i} or {name}
      const varMatch = stem.match(/^(.+)-(\d+)$/);
      if (varMatch) {
        const [, namePart, varIdxStr] = varMatch;
        const pIdx = parseInt(varIdxStr, 10) - 1;
        matchedImg = allImages.find((im) => im.baseName === namePart) || null;
        if (pIdx >= 0 && pIdx < prompts.length) matchedPrompt = prompts[pIdx];
      }
      if (!matchedImg) {
        matchedImg = allImages.find((im) => im.baseName === stem) || null;
      }
      // 2) Try pure numeric {index}
      if (!matchedImg && /^\d+$/.test(stem)) {
        const globalNum = parseInt(stem, 10);
        const zeroBased = (globalNum - 1 - inferredOffset);
        const imgIdx = Math.floor(zeroBased / prompts.length);
        const pIdx = ((zeroBased % prompts.length) + prompts.length) % prompts.length;
        if (imgIdx >= 0 && imgIdx < allImages.length) {
          matchedImg = allImages[imgIdx];
          matchedPrompt = prompts[pIdx] || prompts[0];
        } else if (globalNum - 1 >= 0 && globalNum - 1 < allImages.length) {
          matchedImg = allImages[globalNum - 1];
        }
      }

      if (matchedImg) {
        recovered.push({
          id: `fail-rec-${Date.now()}-${recovered.length}`,
          file: matchedImg.file,
          baseName: matchedImg.baseName,
          prompt: matchedPrompt,
          targetFilename,
          error: errMsg,
          failedAt: '历史记录恢复',
        });
      }
    }
    return recovered;
  }

  async function persistFailedTasks() {
    await idbSet('saved_failed_tasks', STATE.failedTasks);
    updateControlButtons();
  }

  function isNonRetryableError(err) {
    const msg = String(err && err.message ? err.message : err || '').toLowerCase();
    return /(quota_limit|quota|429|limit|上限|安全|safety|policy|手动停止|权限未授予)/i.test(msg);
  }

  function isQuotaLimitError(err) {
    const msg = String(err && err.message ? err.message : err || '');
    return msg.startsWith('QUOTA_LIMIT:');
  }

  async function clearComposerAndAttachments() {
    try {
      setComposerText('');
    } catch {
      // ignore if composer temporarily unavailable
    }
    const previews = findAttachmentPreviews();
    for (const img of previews) {
      let node = img;
      for (let d = 0; node && d < 5; d += 1, node = node.parentElement) {
        const btns = Array.from(node.querySelectorAll('button,[role="button"]')).filter((b) => visible(b) && !insidePanel(b));
        const rm = btns.find((b) => /(移除|删除|取消|close|remove|delete|clear|×|✕)/i.test([b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent].filter(Boolean).join(' ')));
        if (rm) {
          rm.click();
          await sleep(250);
          break;
        }
      }
    }
    const input = findFileInput();
    if (input) {
      try {
        input.value = '';
      } catch {
        // ignore
      }
    }
  }

  function buildMultiImagePrompt(basePrompt, count, forceLightBg = false) {
    let promptText = String(basePrompt || '');
    if (forceLightBg) {
      promptText += '\n[LIGHT BACKGROUND CONSTRAINT]: Strictly use a clean, bright, high-key light background (Value >= 65%, such as warm cream, oatmeal, off-white, soft sand, or pale sky tint). NEVER use dark black, charcoal, muddy brown, or dark hunter green backgrounds.';
    }
    if (count <= 1) return promptText;
    const adapted = promptText
      .replace(/\bthis reference image\b/gi, 'each respective attached reference image')
      .replace(/\bthis image\b/gi, 'each respective attached image');
    return [
      `[BATCH TASK: ${count} SEPARATE IMAGES ATTACHED]`,
      `I have attached ${count} separate reference images (Image 1 to Image ${count}) in order.`,
      `Process EACH image INDIVIDUALLY and IN EXACT ORDER (Image 1 -> Output 1, ..., Image ${count} -> Output ${count}).`,
      `STRICT RULE: Output ${count} SEPARATE standalone generated images (one per attached image). NEVER merge, collage, or grid multiple images into one picture.`,
      `Apply the following instruction independently to each of the ${count} images:`,
      adapted,
    ].join('\n');
  }

  async function executeBatchWithRetry(taskGroup, enforce3x2) {
    const group = Array.isArray(taskGroup) ? taskGroup : [taskGroup];
    const maxAttempts = 3;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (STATE.stopRequested) throw new Error('任务已手动停止');
      try {
        if (attempt > 1) {
          await clearComposerAndAttachments();
          await sleep(400);
        }
        const before = snapshotImages();
        await attachFiles(group.map((t) => t.file));
        const finalPrompt = buildMultiImagePrompt(group[0].prompt, group.length, !!STATE.ui.forceLightBgChk?.checked);
        setComposerText(finalPrompt);
        await sleep(300);

        await waitAndClickSend(18000);

        const newUrls = await waitForReplyImages(before, group.length);
        const saveCount = Math.min(newUrls.length, group.length);
        const saved = [];
        for (let i = 0; i < saveCount; i += 1) {
          const rawBlob = await fetchImageBlob(newUrls[i]);
          const finalBlob = enforce3x2 ? await convertBlobToExact3x2Png(rawBlob) : rawBlob;
          await writeBlobToOutputDir(group[i].targetFilename, finalBlob);
          saved.push(group[i]);
        }
        return {
          saved,
          missing: group.slice(saveCount),
        };
      } catch (err) {
        lastErr = err;
        if (STATE.stopRequested || isNonRetryableError(err) || attempt >= maxAttempts) {
          throw err;
        }
        const backoffMs = attempt === 1 ? 4000 : 9000;
        const names = group.map((t) => t.targetFilename).join(', ');
        log(`[重试 ${attempt}/${maxAttempts - 1}] ${names} (${backoffMs / 1000}s后): ${err.message}`);
        await sleep(backoffMs);
      }
    }
    throw lastErr || new Error('未知错误');
  }

  async function executeSingleTaskWithRetry(task, enforce3x2) {
    return executeBatchWithRetry([task], enforce3x2);
  }

  async function runQueue() {
    if (STATE.outputDirHandle) {
      const ok = await ensureOutputPermission();
      if (!ok) {
        setStatus('输出目录写入权限未授予，请重新点击「选择输出文件夹」', 'error');
        return;
      }
    }
    try {
      STATE.queue = await buildQueue();
    } catch (err) {
      setStatus(err.message, 'error');
      return;
    }

    // Starting a fresh batch clears previous failed queue
    STATE.failedTasks = [];
    await persistFailedTasks();

    STATE.running = true;
    STATE.paused = false;
    STATE.stopRequested = false;
    updateControlButtons();

    const skipExisting = STATE.ui.skipExistingChk.checked;
    const enforce3x2 = STATE.ui.enforce3x2Chk.checked;
    const autoContinue = STATE.ui.autoContinueChk.checked && (STATE.ui.namingInput.value.trim() || '{name}-{i}').includes('{index}');
    const batchSize = Math.max(1, Math.min(5, Number(STATE.ui.batchSizeSelect?.value || 3)));
    const total = STATE.queue.length;
    let doneCount = 0;
    let skipCount = 0;
    let errCount = 0;
    let processedCount = 0;
    let consecutiveFailures = 0;
    let lastFile = '';
    const startedAt = new Date().toLocaleString();

    const syncLastTask = (statusText) => {
      const lines = STATE.ui.logBox.textContent.trim().split('\n').slice(-30);
      saveLastTaskInfo({
        time: startedAt,
        total,
        done: doneCount,
        skipped: skipCount,
        failed: errCount,
        lastFile,
        outputDirName: STATE.outputDirHandle ? STATE.outputDirHandle.name : '',
        statusText,
        logs: lines.join('\n'),
      });
    };

    // Pre-filter skipped files, then group up to batchSize tasks sharing the same prompt
    const pendingTasks = [];
    for (let idx = 0; idx < total; idx += 1) {
      const t = STATE.queue[idx];
      if (skipExisting && ((autoContinue && t.alreadyDone) || (await fileExistsInOutputDir(t.targetFilename)))) {
        skipCount += 1;
        processedCount += 1;
        lastFile = t.targetFilename;
        log(`[跳过] ${t.targetFilename} 已存在`);
      } else {
        pendingTasks.push(t);
      }
    }

    // Group tasks by N-image window + prompt when batchSize > 1; keep exact queue order when batchSize === 1
    const groups = [];
    if (batchSize <= 1) {
      for (const t of pendingTasks) groups.push([t]);
    } else {
      const fileOrder = new Map();
      for (const t of pendingTasks) {
        if (!fileOrder.has(t.file)) fileOrder.set(t.file, fileOrder.size);
      }
      const windowBuckets = new Map();
      for (const t of pendingTasks) {
        const wIdx = Math.floor(fileOrder.get(t.file) / batchSize);
        if (!windowBuckets.has(wIdx)) windowBuckets.set(wIdx, new Map());
        const pMap = windowBuckets.get(wIdx);
        if (!pMap.has(t.prompt)) pMap.set(t.prompt, []);
        pMap.get(t.prompt).push(t);
      }
      for (const pMap of windowBuckets.values()) {
        for (const bucket of pMap.values()) {
          let cur = [];
          for (const t of bucket) {
            if (cur.length >= batchSize || cur.some((x) => x.file === t.file)) {
              groups.push(cur);
              cur = [];
            }
            cur.push(t);
          }
          if (cur.length) groups.push(cur);
        }
      }
    }

    log(`开始任务：共 ${total} 条（单次传 ${batchSize} 张 · 分 ${groups.length} 批运行）`);
    syncLastTask(`运行中 ${processedCount}/${total}`);

    for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
      if (STATE.stopRequested) break;
      while (STATE.paused && !STATE.stopRequested) {
        await sleep(400);
      }
      if (STATE.stopRequested) break;

      const group = groups[gIdx];
      const namesLabel = group.map((t) => t.targetFilename).join(', ');
      setStatus(`进度 ${processedCount + 1}/${total} · 处理 ${namesLabel}`, 'ok');

      try {
        const res = await executeBatchWithRetry(group, enforce3x2);
        const doneKeyName = STATE.outputDirHandle ? `done_keys_${STATE.outputDirHandle.name}` : '';
        const curDoneKeys = doneKeyName ? new Set((await idbGet(doneKeyName)) || []) : null;
        for (const t of res.saved) {
          doneCount += 1;
          processedCount += 1;
          lastFile = t.targetFilename;
          if (curDoneKeys && t.sourceKey) curDoneKeys.add(t.sourceKey);
          log(`[完成] ${t.targetFilename}`);
        }
        if (doneKeyName && curDoneKeys) {
          await idbSet(doneKeyName, Array.from(curDoneKeys));
        }
        if (res.missing.length) {
          for (const m of res.missing) {
            errCount += 1;
            processedCount += 1;
            const msg = `批量返回数量不足（同批仅返回 ${res.saved.length}/${group.length} 张）`;
            log(`[失败] ${m.targetFilename}: ${msg}`);
            STATE.failedTasks.push({
              id: `fail-${Date.now()}-${m.id}`,
              file: m.file,
              baseName: m.baseName,
              prompt: m.prompt,
              targetFilename: m.targetFilename,
              error: msg,
              failedAt: new Date().toTimeString().slice(0, 8),
            });
          }
          await persistFailedTasks();
        }
        consecutiveFailures = 0;
      } catch (err) {
        if (STATE.stopRequested) break;
        consecutiveFailures += 1;
        for (const t of group) {
          errCount += 1;
          processedCount += 1;
          log(`[失败] ${t.targetFilename}: ${err.message}`);
          STATE.failedTasks.push({
            id: `fail-${Date.now()}-${t.id}`,
            file: t.file,
            baseName: t.baseName,
            prompt: t.prompt,
            targetFilename: t.targetFilename,
            error: err.message,
            failedAt: new Date().toTimeString().slice(0, 8),
          });
        }
        await persistFailedTasks();

        if (isQuotaLimitError(err)) {
          STATE.paused = true;
          updateControlButtons();
          setStatus('Gemini 网页端生图额度已达上限，已自动暂停！', 'error');
          log('[额度耗尽自动暂停] 停止继续上传，请等额度重置或换号后点「重跑失败项」');
        } else if (consecutiveFailures >= 3 && gIdx < groups.length - 1) {
          STATE.paused = true;
          updateControlButtons();
          setStatus('连续失败 3 次已自动暂停，请检查 Gemini 页面状态后点「继续」', 'warn');
          log('[熔断暂停] 连续失败 3 次，等待恢复后点继续...');
        }
      }
      syncLastTask(`进度 ${processedCount}/${total}`);

      await sleep(1200);
    }

    STATE.running = false;
    STATE.paused = false;
    updateControlButtons();
    const finalStatus = `全部结束：成功 ${doneCount} · 跳过 ${skipCount} · 失败 ${errCount}`;
    setStatus(finalStatus, errCount ? 'warn' : 'ok');
    syncLastTask(finalStatus);
  }

  async function runFailedTasks() {
    if (!STATE.failedTasks.length) {
      setStatus('当前没有失败任务需要重跑', 'ok');
      return;
    }
    if (!STATE.outputDirHandle) {
      setStatus('请先选择输出文件夹', 'error');
      return;
    }
    const ok = await ensureOutputPermission();
    if (!ok) {
      setStatus('输出目录写入权限未授予，请重新选择输出文件夹', 'error');
      return;
    }

    const batch = [...STATE.failedTasks];
    const enforce3x2 = STATE.ui.enforce3x2Chk.checked;
    STATE.running = true;
    STATE.paused = false;
    STATE.stopRequested = false;
    updateControlButtons();

    await clearComposerAndAttachments();
    let fixedCount = 0;
    let consecutiveFailures = 0;
    log(`开始重跑失败项：共 ${batch.length} 条（锁定原文件名）`);

    for (let i = 0; i < batch.length; i += 1) {
      if (STATE.stopRequested) break;
      while (STATE.paused && !STATE.stopRequested) {
        await sleep(400);
      }
      if (STATE.stopRequested) break;

      const item = batch[i];
      setStatus(`重跑失败 ${i + 1}/${batch.length} · ${item.targetFilename}`, 'ok');
      try {
        await executeSingleTaskWithRetry(item, enforce3x2);
        fixedCount += 1;
        consecutiveFailures = 0;
        STATE.failedTasks = STATE.failedTasks.filter((f) => f.id !== item.id);
        await persistFailedTasks();
        log(`[重跑成功] ${item.targetFilename}`);
      } catch (err) {
        if (STATE.stopRequested) break;
        consecutiveFailures += 1;
        const target = STATE.failedTasks.find((f) => f.id === item.id);
        if (target) {
          target.error = err.message;
          target.failedAt = new Date().toTimeString().slice(0, 8);
          await persistFailedTasks();
        }
        log(`[重跑仍失败] ${item.targetFilename}: ${err.message}`);
        if (isQuotaLimitError(err)) {
          STATE.paused = true;
          updateControlButtons();
          setStatus('Gemini 网页端生图额度已达上限，重跑已自动暂停！', 'error');
          log('[额度耗尽自动暂停] 停止继续上传，请等额度重置后点「重跑失败项」');
        } else if (consecutiveFailures >= 3 && i < batch.length - 1) {
          STATE.paused = true;
          updateControlButtons();
          setStatus('重跑连续失败 3 次已自动暂停，请检查页面状态后点「继续」', 'warn');
        }
      }
      await sleep(1200);
    }

    STATE.running = false;
    STATE.paused = false;
    updateControlButtons();
    const summary = `失败项重跑结束：成功补回 ${fixedCount} 条，剩余失败 ${STATE.failedTasks.length} 条`;
    setStatus(summary, STATE.failedTasks.length ? 'warn' : 'ok');
    // Update saved lastTaskInfo so resolved failures are not re-recovered on refresh
    const curLast = await loadLastTaskInfo();
    if (curLast) {
      const cleanedLogs = STATE.ui.logBox.textContent.trim().split('\n')
        .filter((l) => !/\[失败\]/.test(l) || STATE.failedTasks.some((f) => l.includes(f.targetFilename)))
        .slice(-30)
        .join('\n');
      await saveLastTaskInfo({
        ...curLast,
        failed: STATE.failedTasks.length,
        statusText: summary,
        logs: cleanedLogs,
      });
    }
  }

  // ---------- UI Construction ----------
  function log(msg) {
    if (!STATE.ui) return;
    const t = new Date().toTimeString().slice(0, 8);
    const lines = STATE.ui.logBox.textContent ? STATE.ui.logBox.textContent.trimEnd().split('\n') : [];
    lines.push(`[${t}] ${msg}`);
    // Keep only the latest 40 lines to avoid clutter and memory bloat
    if (lines.length > 40) lines.splice(0, lines.length - 40);
    STATE.ui.logBox.textContent = `${lines.join('\n')}\n`;
    STATE.ui.logBox.scrollTop = STATE.ui.logBox.scrollHeight;
  }

  function setStatus(text, kind = '') {
    if (!STATE.ui) return;
    STATE.ui.statusBox.textContent = text;
    STATE.ui.statusBox.dataset.kind = kind;
  }

  function renderLastTaskInfo(info) {
    if (!STATE.ui || !STATE.ui.lastTaskBox) return;
    if (!info) {
      STATE.ui.lastTaskBox.style.display = 'none';
      return;
    }
    STATE.ui.lastTaskBox.style.display = 'block';
    const dirPart = info.outputDirName ? ` · 输出:${info.outputDirName}` : '';
    const lastPart = info.lastFile ? ` · 最后:${info.lastFile}` : '';
    STATE.ui.lastTaskBox.textContent = `上次任务(${info.time})：成功${info.done}/共${info.total} 跳过${info.skipped} 失败${info.failed}${dirPart}${lastPart}`;
  }

  function renderSources() {
    const box = STATE.ui.sourceChips;
    box.replaceChildren();
    let totalFiles = 0;
    const allPaths = [];
    for (const src of STATE.sources) {
      totalFiles += src.files.length;
      for (const f of src.files) {
        allPaths.push(f.relPath || f.file?.name || f.baseName);
      }
      const chip = document.createElement('span');
      chip.className = 'gbb-chip';
      chip.textContent = `${src.label} (${src.files.length})`;
      const rm = document.createElement('button');
      rm.textContent = '×';
      rm.title = '移除';
      rm.onclick = () => {
        STATE.sources = STATE.sources.filter((x) => x.id !== src.id);
        persistSources();
        renderSources();
      };
      chip.appendChild(rm);
      box.appendChild(chip);
    }
    STATE.ui.sourceCountLabel.textContent = `输入图源（${totalFiles} 张）`;
    if (STATE.ui.pathList) {
      if (allPaths.length) {
        STATE.ui.pathList.style.display = 'block';
        STATE.ui.pathList.textContent = allPaths.join('\n');
      } else {
        STATE.ui.pathList.style.display = 'none';
        STATE.ui.pathList.textContent = '';
      }
    }
  }

  function renderPresetSelect() {
    const sel = STATE.ui.presetSelect;
    sel.replaceChildren();
    for (const p of STATE.presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.name} (${p.prompts.length}条)`;
      sel.appendChild(opt);
    }
    if (!STATE.presets.some((p) => p.id === STATE.activePresetId)) {
      STATE.activePresetId = STATE.presets[0]?.id || '';
    }
    sel.value = STATE.activePresetId;
    const active = STATE.presets.find((p) => p.id === STATE.activePresetId);
    STATE.ui.promptBox.value = active ? active.prompts.join('\n') : '';
  }

  function updateControlButtons() {
    if (!STATE.ui) return;
    const { startBtn, pauseBtn, stopBtn, retryFailedBtn, clearFailedBtn } = STATE.ui;
    const failCount = STATE.failedTasks.length;
    startBtn.disabled = STATE.running;
    pauseBtn.disabled = !STATE.running;
    pauseBtn.textContent = STATE.paused ? '继续' : '暂停';
    stopBtn.disabled = !STATE.running;
    if (retryFailedBtn) {
      retryFailedBtn.disabled = STATE.running || failCount === 0;
      retryFailedBtn.textContent = `重跑失败项 (${failCount})`;
    }
    if (clearFailedBtn) {
      clearFailedBtn.disabled = STATE.running || failCount === 0;
    }
  }

  function makeDraggable(panel, handle) {
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      const r = panel.getBoundingClientRect();
      ox = r.left;
      oy = r.top;
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.left = `${Math.max(8, ox + (e.clientX - sx))}px`;
      panel.style.top = `${Math.max(8, oy + (e.clientY - sy))}px`;
      panel.style.right = 'auto';
    });
    window.addEventListener('mouseup', () => { dragging = false; });
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined) continue;
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'style') node.setAttribute('style', v);
      else if (typeof v === 'boolean') {
        if (v) node.setAttribute(k, '');
        if (k in node) node[k] = v;
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  async function mountUI() {
    if (document.getElementById('gbb-panel')) return;
    const settings = await loadPresetsAndSettings();

    const toggleBtn = el('button', { className: 'gbb-icon-btn', id: 'gbb-toggle', title: '折叠/展开', text: '–' });
    const head = el('div', { id: 'gbb-head' },
      el('div', { id: 'gbb-head-title' },
        el('strong', { text: 'Nano Banana Batch Studio' }),
        el('span', { text: '多文件夹逐图队列 · Win/Mac 直写目录' })
      ),
      el('div', { id: 'gbb-head-actions' }, toggleBtn)
    );

    const sourceCountLabel = el('span', { id: 'gbb-source-count', text: '输入图源（0 张）' });
    const addFolderBtn = el('button', { className: 'gbb-btn small', id: 'gbb-add-folder', text: '+ 添加文件夹' });
    const addFilesBtn = el('button', { className: 'gbb-btn small', id: 'gbb-add-files', text: '+ 选图片' });
    const fileInput = el('input', { type: 'file', id: 'gbb-file-input', accept: 'image/*', multiple: true, hidden: true });
    const sourceChips = el('div', { className: 'gbb-chips', id: 'gbb-source-chips' });
    const pathList = el('div', { className: 'gbb-path-list', id: 'gbb-path-list', style: 'display:none' });

    const outDirLabel = el('span', { id: 'gbb-out-dir', text: '📂 未选择输出目录' });
    const pickOutBtn = el('button', { className: 'gbb-btn small', id: 'gbb-pick-out', text: '选择输出文件夹' });
    const namingInput = el('input', { className: 'gbb-input', id: 'gbb-naming', placeholder: '命名模板，如 {name}-{i}' });
    const skipExistingChk = el('input', { type: 'checkbox', id: 'gbb-skip-existing', checked: true });
    const autoContinueChk = el('input', { type: 'checkbox', id: 'gbb-auto-continue', checked: true });
    const enforce3x2Chk = el('input', { type: 'checkbox', id: 'gbb-enforce-3x2', checked: false });
    const forceLightBgChk = el('input', { type: 'checkbox', id: 'gbb-light-bg', checked: true });
    const batchSizeSelect = el('select', { className: 'gbb-select', id: 'gbb-batch-size', style: 'width:auto;min-width:110px' },
      el('option', { value: '1', text: '1 张/次 (逐图稳)' }),
      el('option', { value: '2', text: '2 张/次' }),
      el('option', { value: '3', text: '3 张/次 (省额)' }),
      el('option', { value: '4', text: '4 张/次' }),
      el('option', { value: '5', text: '5 张/次' })
    );

    const presetSelect = el('select', { className: 'gbb-select', id: 'gbb-preset-select' });
    const presetSaveBtn = el('button', { className: 'gbb-btn small', id: 'gbb-preset-save', text: '保存' });
    const presetNewBtn = el('button', { className: 'gbb-btn small', id: 'gbb-preset-new', text: '另存' });
    const presetDelBtn = el('button', { className: 'gbb-btn small danger', id: 'gbb-preset-del', text: '删' });
    const promptBox = el('textarea', { className: 'gbb-textarea', id: 'gbb-prompt', placeholder: '每行一条提示词，1图会依次跑完这里的所有行' });
    const exportBtn = el('button', { className: 'gbb-btn small', id: 'gbb-export-presets', text: '导出预设 JSON' });
    const importBtn = el('button', { className: 'gbb-btn small', id: 'gbb-import-presets', text: '导入预设 JSON' });
    const importInput = el('input', { type: 'file', id: 'gbb-import-input', accept: '.json,application/json', hidden: true });

    const startBtn = el('button', { className: 'gbb-btn primary', id: 'gbb-start', style: 'flex:1', text: '开始批量生成' });
    const pauseBtn = el('button', { className: 'gbb-btn', id: 'gbb-pause', disabled: true, text: '暂停' });
    const stopBtn = el('button', { className: 'gbb-btn danger', id: 'gbb-stop', disabled: true, text: '停止' });
    const retryFailedBtn = el('button', { className: 'gbb-btn', id: 'gbb-retry-failed', style: 'flex:1', disabled: true, text: '重跑失败项 (0)' });
    const clearFailedBtn = el('button', { className: 'gbb-btn small danger', id: 'gbb-clear-failed', disabled: true, text: '清空失败' });
    const clearLogBtn = el('button', { className: 'gbb-btn small', id: 'gbb-clear-log', text: '清日志' });
    const lastTaskBox = el('div', { className: 'gbb-last-task', id: 'gbb-last-task', style: 'display:none' });
    const statusBox = el('div', { className: 'gbb-status', id: 'gbb-status', text: '就绪：添加文件夹并选择输出目录后即可开跑' });
    const logBox = el('div', { className: 'gbb-log', id: 'gbb-log' });

    const tplSeqBtn = el('button', { className: 'gbb-btn small', text: '1,2,3 ({index})' });
    const tplVarBtn = el('button', { className: 'gbb-btn small', text: '原名-序号 ({name}-{i})' });
    const tplOrigBtn = el('button', { className: 'gbb-btn small', text: '原名 ({name})' });

    const body = el('div', { id: 'gbb-body' },
      el('div', { className: 'gbb-section' },
        el('div', { className: 'gbb-label-row' },
          sourceCountLabel,
          el('div', { className: 'gbb-row' }, addFolderBtn, addFilesBtn, fileInput)
        ),
        sourceChips,
        pathList
      ),
      el('div', { className: 'gbb-section' },
        el('div', { className: 'gbb-label-row' }, outDirLabel, pickOutBtn),
        el('div', { className: 'gbb-row' }, namingInput),
        el('div', { className: 'gbb-row' }, tplSeqBtn, tplVarBtn, tplOrigBtn),
        el('div', { className: 'gbb-hint', text: '{index} 全部流水号(1,2,3) · {name} 原图名 · {i} 单图变体号(1..N)' }),
        el('div', { className: 'gbb-row' },
          el('label', { className: 'gbb-check' }, skipExistingChk, ' 跳过已存在文件'),
          el('label', { className: 'gbb-check' }, autoContinueChk, ' 流水号顺延目录最大号'),
          el('label', { className: 'gbb-check' }, enforce3x2Chk, ' 微调对齐 3:2 (不裁主图)')
        ),
        el('div', { className: 'gbb-row' },
          el('span', { style: 'font-size:12px;color:#9ca3af', text: '单次传图数:' }),
          batchSizeSelect,
          el('label', { className: 'gbb-check', style: 'margin-left:8px' }, forceLightBgChk, ' ☀️ 锁死浅色干净底盘')
        )
      ),
      el('div', { className: 'gbb-section' },
        el('div', { className: 'gbb-label-row' }, el('span', { text: '提示词预设（每行 1 条，逐图循环）' })),
        el('div', { className: 'gbb-row' }, presetSelect, presetSaveBtn, presetNewBtn, presetDelBtn),
        promptBox,
        el('div', { className: 'gbb-row' }, exportBtn, importBtn, importInput)
      ),
      el('div', { className: 'gbb-row' }, startBtn, pauseBtn, stopBtn),
      el('div', { className: 'gbb-row' }, retryFailedBtn, clearFailedBtn, clearLogBtn),
      lastTaskBox,
      statusBox,
      logBox
    );

    const panel = el('div', { id: 'gbb-panel' }, head, body);
    (document.body || document.documentElement).appendChild(panel);
    makeDraggable(panel, head);

    STATE.ui = {
      panel,
      sourceCountLabel,
      sourceChips,
      pathList,
      outDirLabel,
      namingInput,
      skipExistingChk,
      autoContinueChk,
      enforce3x2Chk,
      forceLightBgChk,
      batchSizeSelect,
      presetSelect,
      promptBox,
      startBtn,
      pauseBtn,
      stopBtn,
      retryFailedBtn,
      clearFailedBtn,
      lastTaskBox,
      statusBox,
      logBox,
    };

    STATE.ui.namingInput.value = settings.namingTemplate || '{name}-{i}';
    STATE.ui.skipExistingChk.checked = settings.skipExisting !== false;
    STATE.ui.autoContinueChk.checked = settings.autoContinueIndex === true;
    STATE.ui.enforce3x2Chk.checked = settings.enforce3x2 === true;
    STATE.ui.forceLightBgChk.checked = settings.forceLightBg !== false;
    STATE.ui.batchSizeSelect.value = String(settings.batchSize || 3);

    renderPresetSelect();
    if (settings.promptText) {
      STATE.ui.promptBox.value = settings.promptText;
    }

    // Restore persisted uploaded files/paths, output folder handle, and last task info
    const [savedSources, savedOutHandle, lastTask, savedFailed] = await Promise.all([
      idbGet('saved_sources'),
      idbGet('saved_output_handle'),
      loadLastTaskInfo(),
      idbGet('saved_failed_tasks'),
    ]);
    if (Array.isArray(savedFailed) && savedFailed.length) {
      STATE.failedTasks = savedFailed;
    }
    updateControlButtons();
    if (Array.isArray(savedSources) && savedSources.length) {
      STATE.sources = savedSources;
      renderSources();
    }
    if (savedOutHandle) {
      STATE.outputDirHandle = savedOutHandle;
      const perm = await savedOutHandle.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt');
      STATE.ui.outDirLabel.textContent = perm === 'granted'
        ? `📂 ${savedOutHandle.name}`
        : `📂 ${savedOutHandle.name} (点开始时自动恢复授权)`;
    }
    if (lastTask) {
      renderLastTaskInfo(lastTask);
      if (lastTask.logs) {
        STATE.ui.logBox.textContent = `${lastTask.logs}\n`;
        STATE.ui.logBox.scrollTop = STATE.ui.logBox.scrollHeight;
      }
      if (!STATE.failedTasks.length) {
        const recovered = recoverFailedTasksFromLogs(lastTask);
        if (recovered.length) {
          STATE.failedTasks = recovered;
          await persistFailedTasks();
        }
      }
    }

    panel.querySelector('#gbb-toggle').onclick = () => {
      panel.classList.toggle('collapsed');
      panel.querySelector('#gbb-toggle').textContent = panel.classList.contains('collapsed') ? '+' : '–';
    };
    panel.querySelector('#gbb-add-folder').onclick = addInputFolder;
    panel.querySelector('#gbb-add-files').onclick = () => fileInput.click();
    fileInput.onchange = () => { addLooseFiles(fileInput.files); fileInput.value = ''; };
    panel.querySelector('#gbb-pick-out').onclick = pickOutputFolder;

    STATE.ui.namingInput.onchange = () => saveSettings({ namingTemplate: STATE.ui.namingInput.value });
    tplSeqBtn.onclick = () => { STATE.ui.namingInput.value = '{index}'; saveSettings({ namingTemplate: '{index}' }); };
    tplVarBtn.onclick = () => { STATE.ui.namingInput.value = '{name}-{i}'; saveSettings({ namingTemplate: '{name}-{i}' }); };
    tplOrigBtn.onclick = () => { STATE.ui.namingInput.value = '{name}'; saveSettings({ namingTemplate: '{name}' }); };
    STATE.ui.skipExistingChk.onchange = () => saveSettings({ skipExisting: STATE.ui.skipExistingChk.checked });
    STATE.ui.autoContinueChk.onchange = () => saveSettings({ autoContinueIndex: STATE.ui.autoContinueChk.checked });
    STATE.ui.enforce3x2Chk.onchange = () => saveSettings({ enforce3x2: STATE.ui.enforce3x2Chk.checked });
    STATE.ui.forceLightBgChk.onchange = () => saveSettings({ forceLightBg: STATE.ui.forceLightBgChk.checked });
    STATE.ui.batchSizeSelect.onchange = () => saveSettings({ batchSize: Number(STATE.ui.batchSizeSelect.value) || 3 });

    STATE.ui.presetSelect.onchange = () => {
      STATE.activePresetId = STATE.ui.presetSelect.value;
      saveSettings({ activePresetId: STATE.activePresetId, promptText: '' });
      renderPresetSelect();
    };
    STATE.ui.promptBox.oninput = () => saveSettings({ promptText: STATE.ui.promptBox.value });

    panel.querySelector('#gbb-preset-save').onclick = async () => {
      const p = STATE.presets.find((x) => x.id === STATE.activePresetId);
      if (!p) return;
      p.prompts = STATE.ui.promptBox.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      await savePresets();
      renderPresetSelect();
      setStatus(`已更新预设「${p.name}」`, 'ok');
    };

    panel.querySelector('#gbb-preset-new').onclick = async () => {
      const name = window.prompt('输入新预设名称：', '我的自定义提示词');
      if (!name || !name.trim()) return;
      const newPreset = {
        id: `preset-${Date.now()}`,
        name: name.trim(),
        prompts: STATE.ui.promptBox.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
      };
      STATE.presets.push(newPreset);
      STATE.activePresetId = newPreset.id;
      await savePresets();
      await saveSettings({ activePresetId: newPreset.id });
      renderPresetSelect();
      setStatus(`已创建预设「${newPreset.name}」`, 'ok');
    };

    panel.querySelector('#gbb-preset-del').onclick = async () => {
      if (STATE.presets.length <= 1) {
        setStatus('至少保留 1 个预设', 'warn');
        return;
      }
      STATE.presets = STATE.presets.filter((x) => x.id !== STATE.activePresetId);
      await savePresets();
      renderPresetSelect();
      setStatus('已删除当前预设', 'ok');
    };

    panel.querySelector('#gbb-export-presets').onclick = () => {
      const blob = new Blob([JSON.stringify(STATE.presets, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'gemini-banana-presets.json';
      a.click();
    };

    panel.querySelector('#gbb-import-presets').onclick = () => importInput.click();
    importInput.onchange = async () => {
      const f = importInput.files?.[0];
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        if (!Array.isArray(parsed) || !parsed.length) throw new Error('JSON 格式无效');
        STATE.presets = parsed;
        STATE.activePresetId = parsed[0].id;
        await savePresets();
        renderPresetSelect();
        setStatus(`已导入 ${parsed.length} 个预设`, 'ok');
      } catch (err) {
        setStatus(`导入失败: ${err.message}`, 'error');
      }
      importInput.value = '';
    };

    STATE.ui.startBtn.onclick = runQueue;
    retryFailedBtn.onclick = runFailedTasks;
    clearFailedBtn.onclick = async () => {
      STATE.failedTasks = [];
      await persistFailedTasks();
      const curLast = await loadLastTaskInfo();
      if (curLast) {
        const cleanedLogs = (curLast.logs || '').split('\n').filter((l) => !/\[失败\]/.test(l)).join('\n');
        await saveLastTaskInfo({ ...curLast, failed: 0, logs: cleanedLogs });
      }
      setStatus('已清空失败记录', 'ok');
    };
    clearLogBtn.onclick = async () => {
      STATE.ui.logBox.textContent = '';
      const curLast = await loadLastTaskInfo();
      if (curLast) await saveLastTaskInfo({ ...curLast, logs: '' });
      setStatus('日志已清理', 'ok');
    };
    STATE.ui.pauseBtn.onclick = () => {
      STATE.paused = !STATE.paused;
      updateControlButtons();
      setStatus(STATE.paused ? '已暂停' : '继续执行中...', 'warn');
    };
    STATE.ui.stopBtn.onclick = () => {
      STATE.stopRequested = true;
      STATE.paused = false;
      updateControlButtons();
      setStatus('正在停止当前任务...', 'warn');
    };
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'TOGGLE_GBB_PANEL') {
      const p = document.getElementById('gbb-panel');
      if (p) {
        p.classList.toggle('collapsed');
        const btn = p.querySelector('#gbb-toggle');
        if (btn) btn.textContent = p.classList.contains('collapsed') ? '+' : '–';
      } else {
        mountUI();
      }
    }
  });

  mountUI();
})();
