const byId = id => document.getElementById(id);
const canvas = byId('canvas');
const context = canvas.getContext('2d', { willReadFrequently: true });
const nickname = byId('nickname');
const contributorDialog = byId('contributor-dialog');
const contributorForm = byId('contributor-form');
const sampleForm = byId('sample-form');
const file = byId('file');
const exportDialog = byId('export-dialog');
const profileKey = 'digit-club-contributor';
const ownerTokenKey = 'digit-club-owner-token';
const languageKey = 'digit-club-language';
const nicknamePattern = /^[\p{L}\p{N}][\p{L}\p{N} _'-]{0,23}$/u;
let language = 'en';
let contributor;
let ownerToken;
let renamingContributor = false;
let statsLoaded = false;
let showAllLeaders = false;
let digit;
let source = 'canvas';
let pointer;
let pending;
let submitting = false;
let exporting = false;
let checkingExport = false;
let exportCheckFailed = false;
let exportCooldownUntil = 0;
let exportCooldownTimer;
let galleryPage;
let folderMode = 'digit';
let allSamplesSelected = false;
const selectionIds = new Set();
let latestRequest = 0;

function translate(key, value) {
  if (!key) return '';
  const dictionary = translations[language];
  const message = Object.hasOwn(dictionary, key) ? dictionary[key] : dictionary.requestFailed;
  return value === undefined ? message : message.replace(/\{(?:digit|count)\}/, value);
}

function setText(element, key) {
  element.dataset.i18n = key;
  element.textContent = translate(key, element.dataset.digit);
}

function setLanguage(value) {
  language = Object.hasOwn(translations, value) ? value : 'en';
  document.documentElement.lang = language;
  document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  document.title = translate('title');
  for (const element of document.querySelectorAll('[data-i18n]')) setText(element, element.dataset.i18n);
  for (const element of document.querySelectorAll('[data-i18n-label]')) {
    element.setAttribute('aria-label', translate(element.dataset.i18nLabel, element.dataset.digit));
  }
  for (const element of document.querySelectorAll('[data-i18n-placeholder]')) {
    element.placeholder = translate(element.dataset.i18nPlaceholder);
  }
  for (const picker of document.querySelectorAll('[data-language-picker]')) picker.value = language;
}

function loadLanguage() {
  const preferred = navigator.languages.map(locale => locale.split('-')[0])
    .find(value => Object.hasOwn(translations, value));
  let saved;
  try { saved = localStorage.getItem(languageKey); } catch {}
  setLanguage(saved || preferred || 'en');
  for (const picker of document.querySelectorAll('[data-language-picker]')) {
    picker.addEventListener('change', () => {
      setLanguage(picker.value);
      try { localStorage.setItem(languageKey, language); } catch {}
    });
  }
}

function status(id, key, error = false) {
  const element = byId(id);
  setText(element, key);
  element.classList.toggle('error', error);
}

function updateSubmitAvailability() {
  byId('submit-digit').disabled = !contributor || !statsLoaded || submitting;
  byId('sample-controls').inert = submitting;
  byId('edit-contributor').disabled = submitting;
}

function showContributor() {
  const ready = Boolean(contributor);
  byId('contributor-setup').hidden = ready;
  byId('contributor').hidden = !ready;
  sampleForm.hidden = !ready;
  if (ready) {
    byId('contributor-name').textContent = contributor.nickname;
    setText(byId('contributor-hand'), contributor.hand === 'left' ? 'leftHand' : 'rightHand');
  }
  updateSubmitAvailability();
}

function openContributor() {
  if (contributor) {
    nickname.value = contributor.nickname;
    byId('hand-left').checked = contributor.hand === 'left';
    byId('hand-right').checked = contributor.hand === 'right';
    byId('consent').checked = contributor.consentAccepted;
  }
  setText(byId('contributor-title'), contributor ? 'editTitle' : 'setup');
  setText(byId('cancel-contributor'), contributor ? 'cancel' : 'later');
  setText(byId('save-contributor'), contributor ? 'saveDetails' : 'continue');
  status('contributor-feedback', '');
  contributorDialog.showModal();
}

function showDigitCounts(breakdown, counts) {
  breakdown.hidden = !Array.isArray(counts);
  breakdown.replaceChildren(...(breakdown.hidden ? [] : counts.map((count, digit) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    const value = document.createElement('b');
    label.dataset.digit = digit;
    setText(label, 'digitLabel');
    value.textContent = count;
    item.append(label, value);
    return item;
  })));
}

function showProgress(total, counts) {
  const known = Number.isInteger(total);
  byId('personal-progress').hidden = !known;
  byId('progress-note').hidden = known;
  showDigitCounts(byId('personal-counts'), counts);
  if (known) {
    byId('personal-total').textContent = total;
    setText(byId('personal-unit'), total === 1 ? 'oneSubmission' : 'manySubmissions');
  } else {
    setText(byId('progress-note'), contributor ? 'progressLoading' : 'progressSetup');
  }
}

function loadContributor() {
  try {
    const saved = JSON.parse(localStorage.getItem(profileKey));
    if (typeof saved?.nickname === 'string' && nicknamePattern.test(saved.nickname) &&
        ['left', 'right'].includes(saved.hand) && saved.consentAccepted === true) {
      contributor = { nickname: saved.nickname, hand: saved.hand, consentAccepted: true };
    } else {
      nickname.value = localStorage.getItem('digit-club-nickname') || '';
    }
  } catch {}
  showContributor();
  showProgress(null);
  if (!contributor) openContributor();
}

function contributorToken() {
  if (ownerToken) return ownerToken;
  try {
    const saved = localStorage.getItem(ownerTokenKey);
    if (/^[\da-f]{64}$/.test(saved || '')) {
      ownerToken = saved;
      return ownerToken;
    }
  } catch {}
  ownerToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
  try { localStorage.setItem(ownerTokenKey, ownerToken); } catch {}
  return ownerToken;
}

contributorForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (renamingContributor) return;
  const name = nickname.value.trim();
  if (!nicknamePattern.test(name)) {
    status('contributor-feedback', 'invalidNickname', true);
    nickname.focus();
    return;
  }
  const hand = contributorForm.querySelector('input[name="hand"]:checked')?.value;
  if (!['left', 'right'].includes(hand) || !byId('consent').checked) {
    status('contributor-feedback', 'chooseHandAndConsent', true);
    return;
  }
  const previousNickname = contributor?.nickname;
  const renaming = previousNickname !== undefined && previousNickname !== name;
  if (renaming) {
    renamingContributor = true;
    byId('save-contributor').disabled = byId('cancel-contributor').disabled = true;
    status('contributor-feedback', 'updatingNickname');
    try {
      const response = await fetch('/api/contributor/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previousNickname, nickname: name, ownerToken: contributorToken() }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error((await response.json()).code || 'requestFailed');
    } catch (error) {
      status('contributor-feedback', error.message, true);
      return;
    } finally {
      renamingContributor = false;
      byId('save-contributor').disabled = byId('cancel-contributor').disabled = false;
    }
  }
  if (previousNickname !== name || contributor?.hand !== hand) pending = undefined;
  if (previousNickname !== name) status('feedback', renaming ? 'nicknameUpdated' : '');
  contributor = { nickname: name, hand, consentAccepted: true };
  try { localStorage.setItem(profileKey, JSON.stringify(contributor)); } catch {}
  contributorDialog.close();
  showContributor();
  showProgress(null);
  byId(source === 'canvas' ? 'draw-mode' : 'paper-mode').focus();
  refresh();
});

byId('start-contributor').addEventListener('click', openContributor);
byId('edit-contributor').addEventListener('click', openContributor);
byId('cancel-contributor').addEventListener('click', () => contributorDialog.close());
contributorDialog.addEventListener('cancel', event => {
  if (renamingContributor) event.preventDefault();
});
contributorDialog.addEventListener('close', () => {
  if (!contributor) byId('start-contributor').focus();
});

function pickDigit(value) {
  digit = value;
  const prompt = byId('prompt');
  prompt.textContent = value;
  prompt.dataset.i18nLabel = 'selectedDigit';
  prompt.dataset.digit = value;
  prompt.setAttribute('aria-label', translate('selectedDigit', value));
  [...byId('digits').children].forEach((button, index) => button.setAttribute('aria-pressed', index === value));
}

for (let value = 0; value < 10; value++) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = value;
  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', () => {
    pending = undefined;
    pickDigit(value);
  });
  byId('digits').append(button);
}
pickDigit(0);

function showStats(data, expanded) {
  showProgress(data.personalTotal, data.personalCounts);
  byId('leaderboard-total-count').textContent = data.total;
  byId('leaderboard-total').hidden = false;
  statsLoaded = true;
  updateSubmitAvailability();
  if (expanded !== showAllLeaders) {
    refresh();
    return;
  }
  byId('toggle-leaderboard').hidden = !data.hasMore;
  byId('leaders').replaceChildren(...data.leaders.map(({ nickname: name, count }, index) => {
    const row = document.createElement('li');
    const rank = document.createElement('span');
    rank.className = 'rank';
    rank.textContent = index + 1;
    const label = document.createElement('bdi');
    label.textContent = name;
    const score = document.createElement('strong');
    score.textContent = count;
    row.append(rank, label, score);
    return row;
  }));
  byId('empty').hidden = data.leaders.length > 0;
  setText(byId('empty'), 'leaderboardEmpty');
  setText(byId('live'), 'live');
  byId('live').dataset.live = 'true';
}

async function refresh() {
  const request = ++latestRequest;
  const expanded = showAllLeaders;
  const query = new URLSearchParams();
  if (contributor) query.set('nickname', contributor.nickname);
  if (expanded) query.set('all', '1');
  try {
    const response = await fetch(`/api/leaderboard${query.size ? `?${query}` : ''}`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (request === latestRequest) showStats(data, expanded);
  } catch {
    if (request !== latestRequest) return;
    setText(byId('live'), 'reconnecting');
    byId('live').dataset.live = 'false';
    if (!statsLoaded) setText(byId('empty'), 'tryingToConnect');
    if (contributor && !byId('progress-note').hidden) setText(byId('progress-note'), 'progressReconnect');
  }
}

byId('toggle-leaderboard').addEventListener('click', event => {
  showAllLeaders = !showAllLeaders;
  const button = event.currentTarget;
  button.setAttribute('aria-expanded', showAllLeaders);
  setText(button, showAllLeaders ? 'leaderboardShowTop' : 'leaderboardSeeAll');
  refresh();
});

function position(event) {
  const rect = canvas.getBoundingClientRect();
  return [(event.clientX - rect.left) * canvas.width / rect.width, (event.clientY - rect.top) * canvas.height / rect.height];
}

canvas.addEventListener('pointerdown', event => {
  if (pointer !== undefined || event.button !== 0) return;
  pointer = event.pointerId;
  canvas.setPointerCapture(pointer);
  const [x, y] = position(event);
  context.fillStyle = '#22151d';
  context.strokeStyle = context.fillStyle;
  context.lineWidth = 18;
  context.lineCap = 'round';
  context.beginPath();
  context.arc(x, y, 9, 0, Math.PI * 2);
  context.fill();
  context.beginPath();
  context.moveTo(x, y);
  byId('pad-label').hidden = true;
  pending = undefined;
});
canvas.addEventListener('pointermove', event => {
  if (event.pointerId !== pointer) return;
  const [x, y] = position(event);
  context.lineTo(x, y);
  context.stroke();
  context.beginPath();
  context.moveTo(x, y);
});
for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(eventName, event => {
    if (pointer === event.pointerId) pointer = undefined;
  });
}

function clearSample() {
  pending = undefined;
  context.clearRect(0, 0, canvas.width, canvas.height);
  file.value = '';
  updateFileName();
  byId('pad-label').hidden = false;
}

function updateFileName() {
  const name = file.files[0]?.name || '';
  const label = byId('file-name');
  label.textContent = name;
  label.hidden = !name;
}

function setSource(next) {
  source = next;
  pending = undefined;
  const drawing = next === 'canvas';
  byId('draw-panel').hidden = !drawing;
  byId('paper-panel').hidden = drawing;
  byId('draw-mode').setAttribute('aria-pressed', drawing);
  byId('paper-mode').setAttribute('aria-pressed', !drawing);
  status('feedback', '');
}

async function paperCanvas() {
  const imageFile = file.files[0];
  if (!imageFile) throw new Error('photoRequired');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(imageFile.type) || imageFile.size > 12 * 1024 * 1024) {
    throw new Error('photoType');
  }
  const url = URL.createObjectURL(imageFile);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 800 / Math.max(image.naturalWidth, image.naturalHeight));
    const photo = document.createElement('canvas');
    photo.width = Math.max(1, Math.round(image.naturalWidth * scale));
    photo.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = photo.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, photo.width, photo.height);
    ctx.drawImage(image, 0, 0, photo.width, photo.height);
    return photo;
  } catch {
    throw new Error('photoUnreadable');
  } finally {
    URL.revokeObjectURL(url);
  }
}

function normalize(input, drawing) {
  const { width, height } = input;
  const rgba = input.getContext('2d').getImageData(0, 0, width, height).data;
  const mask = new ImageData(width, height);
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const luminance = .2126 * rgba[index] + .7152 * rgba[index + 1] + .0722 * rgba[index + 2];
      const ink = drawing ? rgba[index + 3] : Math.max(0, (180 - luminance) * 1.6);
      mask.data[index] = mask.data[index + 1] = mask.data[index + 2] = ink;
      mask.data[index + 3] = 255;
      if (ink > 35) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
  }
  const cropWidth = right - left + 1;
  const cropHeight = bottom - top + 1;
  if (right < 0 || Math.max(cropWidth, cropHeight) < (drawing ? 35 : 8)) {
    throw new Error('unclearDigit');
  }
  const crop = document.createElement('canvas');
  crop.width = width;
  crop.height = height;
  crop.getContext('2d').putImageData(mask, 0, 0);
  const output = document.createElement('canvas');
  output.width = output.height = 28;
  const outputContext = output.getContext('2d');
  const scale = 20 / Math.max(cropWidth, cropHeight);
  const outputWidth = cropWidth * scale;
  const outputHeight = cropHeight * scale;
  outputContext.fillStyle = '#000';
  outputContext.fillRect(0, 0, 28, 28);
  outputContext.imageSmoothingQuality = 'high';
  outputContext.drawImage(crop, left, top, cropWidth, cropHeight, (28 - outputWidth) / 2, (28 - outputHeight) / 2, outputWidth, outputHeight);
  return btoa(String.fromCharCode(...outputContext.getImageData(0, 0, 28, 28).data.filter((_, index) => index % 4 === 0)));
}

byId('clear').addEventListener('click', () => {
  clearSample();
  status('feedback', '');
});
byId('draw-mode').addEventListener('click', () => setSource('canvas'));
byId('paper-mode').addEventListener('click', () => setSource('paper'));
file.addEventListener('change', () => {
  pending = undefined;
  updateFileName();
});

sampleForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (byId('submit-digit').disabled || sampleForm.hidden || pointer !== undefined) return;
  submitting = true;
  updateSubmitAvailability();
  status('feedback', 'saving');
  try {
    const inputSource = source;
    const label = digit;
    const image = inputSource === 'canvas' ? canvas : await paperCanvas();
    const pixels = normalize(image, inputSource === 'canvas');
    if (pending?.pixels !== pixels || pending?.digit !== label || pending?.source !== inputSource) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      pending = { id, digit: label, ...contributor, ownerToken: contributorToken(), source: inputSource, pixels };
    }
    const expanded = showAllLeaders;
    const response = await fetch(expanded ? '/api/samples?all=1' : '/api/samples', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pending),
      signal: AbortSignal.timeout(10000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.code || 'requestFailed');
    latestRequest++;
    showStats(data, expanded);
    clearSample();
    pickDigit((label + 1) % 10);
    status('feedback', 'saved');
  } catch (error) {
    const message = ['TimeoutError', 'TypeError'].includes(error.name) ? 'retrySubmit' : error.message;
    status('feedback', message, true);
  } finally {
    submitting = false;
    updateSubmitAvailability();
  }
});

function updateExportControls() {
  const remaining = exportCooldownUntil - Date.now();
  const locked = remaining > 0;
  const disabled = exporting || checkingExport || exportCheckFailed || locked;
  byId('download-export').disabled = disabled;
  byId('browse-dataset').disabled = disabled;
  byId('dataset-browser').inert = disabled;
  byId('key').disabled = disabled;
  byId('cancel-export').disabled = exporting;
  const countdown = byId('export-countdown');
  countdown.hidden = !locked;
  clearTimeout(exportCooldownTimer);
  if (locked) {
    if (byId('export-status').dataset.i18n !== 'exportKeyCooldown') {
      status('export-status', 'exportKeyCooldown', true);
    }
    const seconds = Math.ceil(remaining / 1000);
    countdown.textContent = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map(part => String(part).padStart(2, '0')).join(':');
    exportCooldownTimer = setTimeout(updateExportCountdown, exportDialog.open ? (remaining % 1000 || 1000) : remaining);
  } else if (byId('export-status').dataset.i18n === 'exportKeyCooldown') {
    status('export-status', '');
  }
}

function updateExportCountdown() {
  if (Date.now() >= exportCooldownUntil && exportDialog.open) checkExportStatus();
  else updateExportControls();
}

async function checkExportStatus() {
  if (checkingExport) return;
  checkingExport = true;
  exportCheckFailed = false;
  status('export-status', 'checkingExport');
  updateExportControls();
  try {
    const response = await fetch('/api/export/status', { signal: AbortSignal.timeout(5000) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.code === 'exportNotConfigured' ? data.code : 'exportCheckFailed');
    const { retryAfter } = data;
    exportCooldownUntil = Date.now() + retryAfter * 1000;
    status('export-status', '');
  } catch (error) {
    exportCheckFailed = true;
    status('export-status', error.message === 'exportNotConfigured' ? error.message : 'exportCheckFailed', true);
  } finally {
    checkingExport = false;
    updateExportControls();
  }
}

byId('admin').addEventListener('click', () => {
  byId('key').value = '';
  checkExportStatus();
  exportDialog.showModal();
});
byId('cancel-export').addEventListener('click', () => exportDialog.close());
exportDialog.addEventListener('cancel', event => { if (exporting) event.preventDefault(); });
exportDialog.addEventListener('close', () => {
  byId('key').value = '';
  clearDownloadLink();
  clearSampleBrowser();
  updateExportControls();
});
byId('key').addEventListener('input', () => {
  clearSampleBrowser();
  clearDownloadLink();
});

function clearSampleBrowser() {
  byId('dataset-browser').hidden = true;
  byId('sample-folders').replaceChildren();
  byId('sample-gallery').replaceChildren();
  galleryPage = undefined;
  resetSampleSelection();
  updateBulkActions();
}

function showFolders(mode, entries) {
  galleryPage = undefined;
  folderMode = mode;
  const folders = byId('sample-folders');
  folders.replaceChildren(...entries.map(({ value, count }) => {
    const button = document.createElement('button');
    button.type = 'button';
    const icon = document.createElement('span');
    icon.className = 'folder-icon';
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement(mode === 'digit' ? 'span' : 'bdi');
    if (mode === 'digit') {
      label.dataset.digit = value;
      setText(label, 'digitLabel');
    } else {
      label.textContent = value;
    }
    const quantity = document.createElement('b');
    quantity.textContent = count;
    button.append(icon, label, quantity);
    button.addEventListener('click', () => openSamplePage({ mode, value }, 1));
    return button;
  }));
  setText(byId('dataset-browser-title'), mode === 'digit' ? 'digitFolders' : 'nicknameFolders');
  byId('folders-by-digit').setAttribute('aria-pressed', mode === 'digit');
  byId('folders-by-nickname').setAttribute('aria-pressed', mode === 'nickname');
  byId('sample-folder-modes').hidden = false;
  folders.hidden = false;
  byId('sample-gallery').hidden = true;
  byId('sample-gallery').replaceChildren();
  setText(byId('sample-empty'), 'noNicknameFolders');
  byId('sample-empty').hidden = entries.length > 0;
  byId('sample-pages').hidden = true;
  byId('sample-folder-total').hidden = true;
  byId('back-to-folders').hidden = true;
  byId('dataset-browser').hidden = false;
  resetSampleSelection();
  updateBulkActions();
}

function showSamplePage(folder, { samples, total, selection, page, pages }) {
  if (galleryPage?.folder !== folder || galleryPage?.selection !== selection) {
    resetSampleSelection();
  }
  galleryPage = { folder, page, total, selection };
  const title = byId('dataset-browser-title');
  if (folder.mode === 'digit') {
    title.dataset.digit = folder.value;
    setText(title, 'digitLabel');
  } else {
    delete title.dataset.i18n;
    title.textContent = folder.value;
  }
  byId('sample-folder-total').textContent = total;
  byId('sample-folder-total').hidden = false;
  byId('sample-folders').hidden = true;
  byId('sample-folder-modes').hidden = true;
  byId('back-to-folders').hidden = false;
  const gallery = byId('sample-gallery');
  const dateFormat = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
  gallery.replaceChildren(...samples.map(sample => {
    const item = document.createElement('li');
    const selectionLabel = document.createElement('label');
    selectionLabel.className = 'sample-select';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.sampleId = sample.id;
    const selectionText = document.createElement('span');
    selectionText.className = 'visually-hidden';
    setText(selectionText, 'selectSample');
    selectionLabel.append(checkbox, selectionText);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked !== allSamplesSelected) selectionIds.add(sample.id);
      else selectionIds.delete(sample.id);
      updateBulkActions();
    });
    const image = document.createElement('img');
    image.src = `data:image/png;base64,${sample.image}`;
    image.alt = translate('digitLabel', sample.digit);
    const label = document.createElement('span');
    label.dataset.digit = sample.digit;
    setText(label, 'digitLabel');
    const name = document.createElement('bdi');
    name.textContent = sample.nickname;
    const time = document.createElement('time');
    time.dateTime = sample.created;
    time.textContent = dateFormat.format(new Date(sample.created));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'text-button sample-delete';
    setText(remove, 'deleteSample');
    remove.addEventListener('click', () => {
      if (window.confirm(translate('confirmSampleDelete'))) openSamplePage(folder, page, sample.id);
    });
    item.append(selectionLabel, image);
    if (folder.mode === 'nickname') item.append(label);
    item.append(name, time, remove);
    return item;
  }));
  gallery.hidden = samples.length === 0;
  setText(byId('sample-empty'), 'emptyFolder');
  byId('sample-empty').hidden = samples.length > 0;
  byId('sample-page-number').textContent = `${page} / ${pages}`;
  byId('sample-pages').hidden = pages <= 1;
  byId('previous-sample-page').disabled = page <= 1;
  byId('next-sample-page').disabled = page >= pages;
  updateBulkActions();
}

function openFolders(mode = 'digit') {
  return runAdminAction(mode === 'digit' ? '/api/export/counts' : '/api/export/nicknames', 'loadingSamples', async response => {
    const { counts, folders } = await response.json();
    const entries = mode === 'digit' ? counts.map((count, value) => ({ value, count }))
      : folders.map(({ nickname, count }) => ({ value: nickname, count }));
    showFolders(mode, entries);
    status('export-status', '');
  });
}

function openSamplePage(folder, page, id) {
  const query = new URLSearchParams({ [folder.mode]: folder.value, page });
  const path = id ? `/api/export/samples/${id}?${query}` : `/api/export/samples?${query}`;
  return runAdminAction(path, id ? 'deletingSample' : 'loadingSamples', async response => {
    const data = await response.json();
    showSamplePage(folder, data);
    status('export-status', id ? (data.removed ? 'sampleDeleted' : 'sampleAlreadyRemoved') : '');
    if (id) refresh();
  }, id ? 'DELETE' : 'GET');
}

function resetSampleSelection() {
  allSamplesSelected = false;
  selectionIds.clear();
}

function selectedSampleCount() {
  return allSamplesSelected ? galleryPage.total - selectionIds.size : selectionIds.size;
}

function updateBulkActions() {
  const total = galleryPage?.total || 0;
  const selected = selectedSampleCount();
  const master = byId('select-sample-folder');
  master.checked = total > 0 && selected === total;
  master.indeterminate = selected > 0 && selected < total;
  byId('selected-sample-count').textContent = selected;
  byId('sample-bulk-actions').hidden = total === 0;
  byId('export-selected-samples').disabled = selected === 0;
  byId('delete-selected-samples').disabled = selected === 0;
  for (const checkbox of byId('sample-gallery').querySelectorAll('input[data-sample-id]')) {
    checkbox.checked = selectionIds.has(checkbox.dataset.sampleId) !== allSamplesSelected;
  }
}

function selectedSamplesRequest(loadingMessage, onSuccess, method) {
  const { folder, page, selection } = galleryPage;
  const query = new URLSearchParams({ [folder.mode]: folder.value, page });
  if (method === 'POST') query.set('download', '1');
  const payload = { all: allSamplesSelected, ids: [...selectionIds], selection };
  return runAdminAction(`/api/export/samples/selection?${query}`, loadingMessage, onSuccess, method, payload);
}

function clearDownloadLink() {
  const link = byId('download-ready');
  link.hidden = true;
  link.removeAttribute('href');
}

async function showDownloadLink(response) {
  const { download } = await response.json();
  if (typeof download !== 'string' || !/^\/api\/export\/download\/[a-f0-9]{64}$/.test(download)) {
    throw new Error('exportInterrupted');
  }
  const link = byId('download-ready');
  link.href = download;
  link.hidden = false;
  status('export-status', 'zipReady');
  link.focus();
}

byId('download-ready').addEventListener('click', () => {
  setTimeout(clearDownloadLink, 0);
  status('export-status', 'downloadStarted');
});

byId('folders-by-digit').addEventListener('click', () => openFolders('digit'));
byId('folders-by-nickname').addEventListener('click', () => openFolders('nickname'));
byId('back-to-folders').addEventListener('click', () => openFolders(folderMode));
byId('previous-sample-page').addEventListener('click', () => openSamplePage(galleryPage.folder, galleryPage.page - 1));
byId('next-sample-page').addEventListener('click', () => openSamplePage(galleryPage.folder, galleryPage.page + 1));
byId('select-sample-folder').addEventListener('change', event => {
  resetSampleSelection();
  allSamplesSelected = event.currentTarget.checked;
  updateBulkActions();
});
byId('export-selected-samples').addEventListener('click', () => {
  if (byId('export-selected-samples').disabled) return;
  return selectedSamplesRequest('preparingZip', showDownloadLink, 'POST');
});
byId('delete-selected-samples').addEventListener('click', () => {
  if (byId('delete-selected-samples').disabled) return;
  const { folder } = galleryPage;
  if (!window.confirm(translate('confirmSelectedDelete', selectedSampleCount()))) return;
  return selectedSamplesRequest('deletingSelectedSamples', async response => {
    showSamplePage(folder, await response.json());
    status('export-status', 'selectedSamplesDeleted');
    refresh();
  }, 'DELETE');
});

async function runAdminAction(path, loadingMessage, onSuccess, method = 'GET', payload) {
  if (byId('download-export').disabled) return;
  const key = byId('key');
  if (!key.value.trim()) {
    status('export-status', 'keyRequired', true);
    key.focus();
    return;
  }
  exporting = true;
  clearDownloadLink();
  const downloading = loadingMessage === 'preparingZip';
  updateExportControls();
  status('export-status', loadingMessage);
  try {
    const headers = { Authorization: `Bearer ${key.value}` };
    if (payload) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {
      method,
      headers,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 429) {
      const seconds = Number(response.headers.get('Retry-After')) || 900;
      exportCooldownUntil = Date.now() + Math.max(seconds, 1) * 1000;
      clearSampleBrowser();
      return;
    }
    if (response.status === 401 || response.status === 503) clearSampleBrowser();
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.code || (downloading ? 'exportInterrupted' : 'requestFailed'));
    }
    await onSuccess(response);
  } catch (error) {
    let message = error.message;
    if (downloading && error.name === 'TimeoutError') message = 'exportTimedOut';
    else if (downloading && error.name === 'TypeError') message = 'exportInterrupted';
    status('export-status', message, true);
  } finally {
    exporting = false;
    updateExportControls();
  }
}

byId('export-form').addEventListener('submit', event => {
  event.preventDefault();
  if (event.submitter === byId('browse-dataset')) {
    return openFolders();
  }
  return runAdminAction('/api/export', 'preparingZip', showDownloadLink, 'POST');
});

loadLanguage();
loadContributor();
refresh();
setInterval(refresh, 4000);
