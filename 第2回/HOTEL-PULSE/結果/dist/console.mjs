import {
  buildSnapshot, makeDemoSources, parsePerformanceTsv, parseIncidentTsv, parseUiuxTsv
} from './aggregate.mjs';
import { readResultFile } from './scoring.mjs';
import { createPresentation, toggleFullscreen } from './presentation.mjs';
import { orderTeamsForDisplay } from './ranking-frames.mjs';

const byId = id => document.getElementById(id);
const japaneseNumber = new Intl.NumberFormat('ja-JP');
const scores = new Intl.NumberFormat('ja-JP', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rehearsalEnabled = new URLSearchParams(location.search).get('rehearsal') === '1';
const sourceDefinitions = [
  {
    key: 'performanceTsv', label: '性能改善', filename: 'result.tsv', parse: parsePerformanceTsv,
    input: byId('file-input'), choose: byId('choose-file'), status: byId('performance-source-status')
  },
  {
    key: 'incidentTsv', label: '障害対応', filename: 'incident_result.tsv', parse: parseIncidentTsv,
    input: byId('incident-file-input'), choose: byId('choose-incident-file'), status: byId('incident-source-status')
  },
  {
    key: 'uiuxTsv', label: 'UI/UX', filename: 'uiux_result.tsv', parse: parseUiuxTsv,
    input: byId('uiux-file-input'), choose: byId('choose-uiux-file'), status: byId('uiux-source-status')
  }
];
const configByKey = new Map(sourceDefinitions.map(config => [config.key, config]));
const configByFilename = new Map(sourceDefinitions.map(config => [config.filename, config]));
const sourceCount = sourceDefinitions.length;

const consoleRoot = byId('console');
const rehearsalButton = document.querySelector('[data-mode="demo"]');
const pasteInput = byId('paste-input');
const pasteSource = byId('paste-source');
const loadPaste = byId('load-paste');
const dropZone = byId('drop-zone');
const startButton = byId('start');
const checkButton = byId('check-show');
const resetButton = byId('reset-show');
const previewRows = byId('preview-rows');

const liveSources = new Map();
const sourceErrors = new Map();
const reads = new Map();
let mode = 'live';
let snapshot = null;
let demoSnapshot = null;
let renderedSnapshot = null;
let aggregateError = '';
let dropError = '';
let consoleMessage = '';
let adminState = null;
let pendingStart = null;
let operation = '';

const presentation = createPresentation({
  root: byId('presentation'),
  onExit: () => {
    consoleRoot.hidden = false;
    startButton.focus();
  }
});

function setText(id, text) {
  byId(id).textContent = text;
}

function showNotice() {
  const importErrors = mode === 'live' ? [
    ...sourceDefinitions.map(({ key }) => sourceErrors.get(key)),
    aggregateError,
    dropError
  ] : [];
  const message = [...importErrors, consoleMessage].filter(Boolean).join('\n');
  byId('notice').hidden = !message;
  setText('notice', message);
}

function addCell(row, text, className) {
  const cell = row.insertCell();
  cell.textContent = text;
  cell.className = className;
}

function renderPreview(current) {
  if (current === renderedSnapshot) return;
  renderedSnapshot = current;
  previewRows.replaceChildren();
  byId('precision-note').hidden = !current?.precisionNotes?.length;
  if (!current) return;

  const teams = orderTeamsForDisplay(current.teams);
  const rows = document.createDocumentFragment();
  for (const team of teams) {
    const row = document.createElement('tr');
    addCell(row, `${japaneseNumber.format(team.overallRank)}位`, 'rank-cell');
    addCell(row, team.groupName, 'team-cell');
    addCell(row, scores.format(team.performanceScore), 'num');
    addCell(row, scores.format(team.incidentScore), 'num');
    addCell(row, scores.format(team.uiScore), 'num');
    addCell(row, scores.format(team.totalScore), 'num total-cell');
    rows.append(row);
  }
  previewRows.append(rows);
}

function sourceTexts() {
  return Object.fromEntries(sourceDefinitions.map(({ key }) => [key, liveSources.get(key)?.rawTsv ?? null]));
}

function refreshImportState() {
  snapshot = null;
  aggregateError = '';
  if (liveSources.size === sourceCount && !reads.size && !dropError) {
    try {
      snapshot = buildSnapshot(sourceTexts());
    } catch (error) {
      aggregateError = error.message;
    }
  }
  refresh();
}

function clearLiveImports() {
  liveSources.clear();
  sourceErrors.clear();
  reads.clear();
  snapshot = null;
  aggregateError = '';
  dropError = '';
  consoleMessage = '';
  pasteInput.value = '';
  pasteSource.selectedIndex = 0;
  byId('paste-panel').open = false;
  for (const { input } of sourceDefinitions) input.value = '';
}

function canImport() {
  return mode === 'live' && !consoleRoot.hidden && !operation && !pendingStart && !adminState?.show;
}

function refresh() {
  const isDemo = mode === 'demo';
  const hasPublished = Boolean(adminState?.show);
  const locked = Boolean(operation || pendingStart);
  const current = isDemo ? demoSnapshot : snapshot;
  const controlsVisible = isDemo || !hasPublished;
  const imported = isDemo && demoSnapshot ? sourceCount : liveSources.size;
  const teamCount = current?.teamCount ?? (!isDemo ? liveSources.get('performanceTsv')?.teamCount : null);
  const showPanel = byId('show-panel');

  showPanel.hidden = isDemo || Boolean(adminState && !hasPublished && !pendingStart && !operation);
  setText('show-status', operation === 'status' ? '発表状態を確認しています。'
    : operation === 'reset' ? '発表をリセットしています。'
    : operation === 'start' ? '発表を開始しています。'
    : pendingStart ? '前回の発表開始を確認しています。'
    : hasPublished ? '発表が保存されています。'
    : adminState ? '結果発表を開始できます。' : '発表の状態を確認できません。');
  byId('open-show').hidden = !hasPublished;
  checkButton.hidden = Boolean(adminState && !hasPublished && !pendingStart);
  checkButton.disabled = Boolean(operation);
  resetButton.hidden = !hasPublished;
  resetButton.disabled = locked || Boolean(reads.size);

  byId('import-view').hidden = isDemo || hasPublished;
  byId('demo-mode').hidden = !isDemo;
  byId('result-controls').hidden = !controlsVisible;
  byId('preview-card').hidden = !controlsVisible || !current;
  setText('team-count', teamCount == null ? '—' : `${japaneseNumber.format(teamCount)}チーム`);
  setText('loaded-count', `${imported} / ${sourceCount}`);
  setText('match-status', current ? '一致' : aggregateError && !isDemo ? '要確認' : '確認待ち');
  renderPreview(controlsVisible ? current : null);

  const editable = canImport();
  for (const { key, input, choose, status } of sourceDefinitions) {
    choose.disabled = input.disabled = !editable || reads.has(key);
    const source = liveSources.get(key);
    status.textContent = reads.has(key) ? '読込中' : sourceErrors.has(key) ? '要確認'
      : source ? `読込済み · ${source.name}` : '未読込';
  }
  pasteSource.disabled = pasteInput.disabled = !editable;
  loadPaste.disabled = !editable || reads.has(pasteSource.value);
  rehearsalButton.disabled = locked || Boolean(reads.size);

  startButton.disabled = Boolean(operation || !current || (!isDemo && (!adminState || hasPublished)));
  startButton.textContent = isDemo ? 'リハーサルを開始' : pendingStart
    ? '発表開始を再試行' : '結果発表を開始';
  showNotice();
}

async function readSource(entry, token) {
  const config = configByKey.get(entry.key);
  try {
    const rawTsv = entry.file ? await readResultFile(entry.file, config.filename) : entry.text;
    if (reads.get(entry.key) !== token) return;
    const rows = config.parse(rawTsv);
    liveSources.set(entry.key, { rawTsv, name: entry.file?.name ?? '貼り付けたTSV', teamCount: rows.length });
  } catch (error) {
    if (reads.get(entry.key) !== token) return;
    sourceErrors.set(entry.key, `${config.label}（${config.filename}）\n${error.message || '結果を読み込めませんでした。'}`);
  } finally {
    if (reads.get(entry.key) === token) {
      reads.delete(entry.key);
      refreshImportState();
    }
  }
}

function beginImports(entries) {
  if (!canImport()) return;
  dropError = '';
  consoleMessage = '';
  const tasks = entries.map(entry => {
    const token = Symbol();
    liveSources.delete(entry.key);
    sourceErrors.delete(entry.key);
    reads.set(entry.key, token);
    return { entry, token };
  });
  refreshImportState();
  for (const { entry, token } of tasks) void readSource(entry, token);
}

function importDroppedFiles(files) {
  const entries = new Map();
  for (const file of files) {
    const config = configByFilename.get(file.name.toLowerCase());
    if (!config || entries.has(config.key)) {
      dropError = '同名ファイルを除き、result.tsv・incident_result.tsv・uiux_result.tsv を各1つ指定してください。別のファイル名の場合は部門ごとの選択ボタンを使用してください。';
      refreshImportState();
      return;
    }
    entries.set(config.key, { key: config.key, file });
  }
  beginImports([...entries.values()]);
}

function switchMode(nextMode) {
  if (!rehearsalEnabled || nextMode === mode || consoleRoot.hidden || operation || pendingStart || reads.size) return;
  consoleMessage = '';
  if (nextMode === 'demo') {
    try {
      demoSnapshot = buildSnapshot(makeDemoSources());
    } catch (error) {
      consoleMessage = error.message;
      showNotice();
      return;
    }
  } else {
    demoSnapshot = null;
  }
  mode = nextMode;
  byId('settings').open = false;
  rehearsalButton.hidden = mode === 'demo';
  refresh();
  const focus = mode === 'demo' ? byId('preview-title') : adminState?.show ? byId('open-show') : byId('import-title');
  focus.focus();
}

function startRehearsal() {
  try {
    consoleRoot.hidden = true;
    presentation.start(demoSnapshot, { demo: true });
  } catch (error) {
    consoleRoot.hidden = false;
    consoleMessage = error.message;
    showNotice();
  }
}

class AdminRequestError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestAdmin(path, body) {
  const response = await fetch(`/api/admin/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
    body
  });
  const state = await response.json().catch(() => null);
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? '運営者としてサインインしてから、発表状態を再確認してください。'
      : state?.error || 'サーバーとの通信に失敗しました。';
    throw new AdminRequestError(response.status, message, state?.code);
  }
  if (!Number.isSafeInteger(state?.revision) || state.revision < 0 ||
      (state.show !== null && typeof state.show?.id !== 'string')) {
    throw new Error('サーバーの応答から発表状態を確認できませんでした。');
  }
  return state;
}

function acceptAdminState(state) {
  adminState = state;
  if (!pendingStart) return;
  if (state.show?.id === pendingStart.requestId) {
    pendingStart = null;
    location.replace('/');
    return 'published';
  }
  if (state.show || state.revision > pendingStart.revision) {
    pendingStart = null;
    return 'changed';
  }
  return 'unresolved';
}

async function checkAdminState() {
  if (operation) return;
  operation = 'status';
  consoleMessage = '';
  refresh();
  try {
    const outcome = acceptAdminState(await requestAdmin('status'));
    if (outcome === 'unresolved') consoleMessage = '発表開始を再試行すると、同じリクエストの結果を確認できます。';
    if (outcome === 'changed') consoleMessage = '発表状態が更新されました。現在の状態を確認してください。';
  } catch (error) {
    consoleMessage = error instanceof AdminRequestError
      ? error.message : '発表状態を確認できませんでした。通信が回復してから再確認してください。';
  } finally {
    operation = '';
    refresh();
  }
}

async function publishPresentation() {
  if (startButton.disabled || operation) return;
  if (mode === 'demo') {
    startRehearsal();
    return;
  }

  if (!pendingStart) {
    try {
      const requestId = crypto.randomUUID();
      const revision = adminState.revision;
      pendingStart = {
        requestId,
        revision,
        body: JSON.stringify({ requestId, expectedRevision: revision, ...sourceTexts() })
      };
    } catch (error) {
      consoleMessage = error.message;
      showNotice();
      return;
    }
  }

  operation = 'start';
  consoleMessage = '';
  refresh();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await requestAdmin('start', pendingStart.body);
        if (acceptAdminState(result) === 'published') return;
        consoleMessage = 'サーバーの応答から今回の発表を確認できませんでした。';
        return;
      } catch (error) {
        const invalid = [400, 413, 415, 422].includes(error.status);
        if (invalid && !pendingStart.uncertain) {
          pendingStart = null;
          consoleMessage = error.message;
          return;
        }

        pendingStart.uncertain = true;
        const state = await requestAdmin('status').catch(() => null);
        const outcome = state && acceptAdminState(state);
        if (outcome === 'published') return;
        if (outcome === 'unresolved' && invalid) {
          pendingStart = null;
          consoleMessage = error.message;
          return;
        }
        if (outcome === 'changed' || (outcome === 'unresolved' && error.code === 'conflict')) {
          pendingStart = null;
          consoleMessage = '発表状態が更新されました。現在の状態を確認してください。';
          return;
        }

        const transient = !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
        if (attempt === 0 && transient && outcome === 'unresolved') continue;
        consoleMessage = error instanceof AdminRequestError && !transient ? error.message + '\n' : '';
        consoleMessage += '発表開始を確認できませんでした。再試行するまでTSVは変更できません。';
        return;
      }
    }
  } finally {
    operation = '';
    refresh();
  }
}

async function resetPresentation() {
  if (resetButton.disabled || resetButton.hidden || operation || !adminState?.show) return;
  if (!window.confirm('現在の発表を終了して、閲覧画面を待機画面に戻しますか？')) return;

  operation = 'reset';
  const expectedRevision = adminState.revision;
  consoleMessage = '';
  refresh();
  try {
    adminState = await requestAdmin('reset', JSON.stringify({ confirm: true, expectedRevision }));
  } catch (error) {
    const state = await requestAdmin('status').catch(() => null);
    if (state) adminState = state;
    consoleMessage = error instanceof AdminRequestError ? error.message
      : 'リセットを確認できませんでした。発表状態を確認してください。';
  } finally {
    if (!adminState.show && adminState.revision > expectedRevision) {
      clearLiveImports();
    }
    operation = '';
    refresh();
  }
}

if (rehearsalEnabled) {
  rehearsalButton.hidden = false;
  rehearsalButton.addEventListener('click', () => switchMode('demo'));
  document.querySelector('[data-mode="live"]').addEventListener('click', () => switchMode('live'));
}
for (const { key, input, choose } of sourceDefinitions) {
  choose.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const [file] = input.files;
    input.value = '';
    if (file) beginImports([{ key, file }]);
  });
}
pasteSource.addEventListener('change', refresh);
loadPaste.addEventListener('click', () => {
  beginImports([{ key: pasteSource.value, text: pasteInput.value }]);
});

document.addEventListener('dragover', event => {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
});
document.addEventListener('drop', event => {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
});
dropZone.addEventListener('dragover', event => {
  if (canImport() && event.dataTransfer?.types.includes('Files')) dropZone.classList.add('dragging');
});
dropZone.addEventListener('dragleave', event => {
  if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove('dragging');
});
dropZone.addEventListener('drop', event => {
  dropZone.classList.remove('dragging');
  if (canImport() && event.dataTransfer?.files.length) importDroppedFiles(event.dataTransfer.files);
});

byId('console-fullscreen').addEventListener('click', async () => {
  if (!await toggleFullscreen()) {
    consoleMessage = '全画面に切り替えられません。通常のブラウザタブから開き、ブラウザ標準の全画面操作を使ってください。';
    showNotice();
  }
});
startButton.addEventListener('click', () => void publishPresentation());
checkButton.addEventListener('click', () => void checkAdminState());
resetButton.addEventListener('click', () => void resetPresentation());
window.addEventListener('online', () => {
  if (mode === 'live' && (!adminState || pendingStart)) void checkAdminState();
});

void checkAdminState();
