// SENSEKI SCAN — Electron メインプロセス
// 役割: ウィンドウ生成 / 辞書(テンプレート)の読み込み・ユーザー辞書のマージ / CSV保存ダイアログ / 自動更新
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, screen } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');

let win;

// ---- メインプロセス側の文言（ダイアログ）。言語は renderer と同じ settings.lang、無ければ OS の言語（日本語以外は英語） ----
// renderer の i18n.js と同じ「日本語をキーにする」方式。settings.json は save-user-data で書かれるたびに読み直す
let LANG = null;
function lang() {
  if (LANG) return LANG;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
    if (st.lang === 'en' || st.lang === 'ja') return (LANG = st.lang);
  } catch {}
  return (LANG = String(app.getLocale() || 'ja').toLowerCase().startsWith('ja') ? 'ja' : 'en');
}
const MAIN_EN = {
  'アップデート': 'Update',
  '新しいバージョン v{0} があります（現在 v{1}）': 'Version v{0} is available (you have v{1})',
  '更新内容:\n': "What's new:\n",
  '今すぐ更新': 'Update now', 'あとで': 'Later', 'このバージョンをスキップ': 'Skip this version', '詳しい説明を見る': 'Release notes',
  '更新のダウンロードに失敗しました': 'Failed to download the update',
  'v{0} のダウンロードが完了しました': 'v{0} has been downloaded',
  '再起動して更新': 'Restart and update', 'アプリ終了時に適用': 'Apply when the app closes',
  'CSVを保存': 'Save CSV', 'SENSEKI FEVER 用のファイルを保存': 'Save file for SENSEKI FEVER', 'ラリー解析の保存ファイル': 'Rally analysis file', '録画ファイル': 'Recording', 'ラリー解析': 'Rally analysis', 'レポートを保存': 'Save report', 'テキスト': 'Text', 'ハイライトの保存先フォルダ': 'Folder for highlight videos',
  'ほかの録画を解析中です': 'Another recording is being analyzed', '録画ファイルが見つかりません': 'Recording not found', '解析が途中で止まりました': 'The analysis stopped unexpectedly',
};
const tm = (key, ...args) => (lang() === 'en' && MAIN_EN[key] != null ? MAIN_EN[key] : key).replace(/\{(\d+)\}/g, (m, i) => args[i] === undefined ? m : String(args[i]));

// ---- ウィンドウの位置と大きさを覚える（userData/window-state.json に key ごと）----
// 位置を指定しないと Windows が毎回メインモニターに出すため、前回閉じた場所で開き直す。
// 保存先のモニターが外れている等でタイトルバーが見えない位置なら、保存値を捨てて既定（メインモニター）に戻す
const winStatePath = () => path.join(app.getPath('userData'), 'window-state.json');
const loadWinStates = () => { try { return JSON.parse(fs.readFileSync(winStatePath(), 'utf8')) || {}; } catch { return {}; } };
function restoreBounds(key, width, height) {
  const s = loadWinStates()[key];
  if (!s || ![s.x, s.y, s.width, s.height].every(Number.isFinite)) return { width, height };
  // タイトルバー（上端 40px）がどこかのモニターの作業領域に 100x20 以上かかっていれば掴める＝採用
  const visible = screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(s.x + s.width, a.x + a.width) - Math.max(s.x, a.x);
    const h = Math.min(s.y + 40, a.y + a.height) - Math.max(s.y, a.y);
    return w >= 100 && h >= 20;
  });
  if (!visible) return { width, height };
  return { x: s.x, y: s.y, width: Math.max(400, s.width), height: Math.max(300, s.height), maximized: !!s.maximized };
}
// 拡大率の違うモニターでは生成時の x/y/width/height だとサイズが縮む（1360→907 を実測）。生成後に setBounds し直すと合う
function trackBounds(key, w, bounds) {
  if (bounds.x != null) w.setBounds(bounds);
  w.on('close', () => {
    try {
      const all = loadWinStates();
      all[key] = { ...w.getNormalBounds(), maximized: w.isMaximized() };
      fs.writeFileSync(winStatePath(), JSON.stringify(all));
    } catch {}
  });
}

function createWindow() {
  const { maximized, ...bounds } = restoreBounds('main', 1360, 940);
  win = new BrowserWindow({
    ...bounds,
    title: 'SENSEKI SCAN',
    icon: path.join(__dirname, 'assets', 'icon.png'), // dev起動時のウィンドウアイコン（配布exeはbuild/icon.ico）
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  trackBounds('main', win, bounds);
  if (maximized) win.maximize();
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();
  // 自動更新: GitHub Releases (build.publish の repo) の latest.yml を確認し、新版があれば
  // ダイアログで「今すぐ更新 / あとで / このバージョンをスキップ」を選ばせる（更新内容=Releaseの説明文を表示）。
  // 開発起動(未パッケージ)では何もしない。失敗（オフライン等）は無害なのでログに留める
  autoUpdater.autoDownload = false;
  const updaterStatePath = () => path.join(app.getPath('userData'), 'updater.json');
  const loadUpdaterState = () => { try { return JSON.parse(fs.readFileSync(updaterStatePath(), 'utf8')); } catch { return {}; } };
  // ダウンロード中の進み具合を、画面の下の帯とタスクバーに出す（p=null で消す）。
  // v1.2.0 までは終わるまで何も出ず、「今すぐ更新を押しても変わらない」と見えて途中で閉じられた（閉じると最初からになる）
  let updatingTo = null;
  const showUpdateProgress = p => {
    if (!win || win.isDestroyed()) return;
    win.setProgressBar(!p ? -1 : p.total ? Math.min(1, p.transferred / p.total) : 2); // 2 = 長さが分からない間の動く表示
    win.webContents.send('update-progress', p && { version: updatingTo, transferred: p.transferred, total: p.total });
  };
  autoUpdater.on('download-progress', p => showUpdateProgress(p));
  autoUpdater.on('update-available', async info => {
    if (loadUpdaterState().skipVersion === info.version) return;
    // Releaseの説明文（GitHubはHTML・手動時はmarkdownの可能性）→ ダイアログ向けに「・」箇条書き化
    let notes = info.releaseNotes || '';
    if (Array.isArray(notes)) notes = notes.map(n => n.note || '').join('\n');
    notes = String(notes)
      .replace(/<li[^>]*>/gi, '\n・')
      .replace(/<br[^>]*>/gi, '\n')
      .replace(/<\/(p|div|ul|ol|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
      .replace(/^[ \t]*[-*]\s+/gm, '・')
      .replace(/[#`]/g, '')
      .split('\n').map(s => s.trim()).join('\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
    // ダイアログは素のテキストでURLはクリックできない → URLだけの行は消し、「詳しい説明を見る」ボタンでブラウザに開く
    notes = notes.split('\n').filter(l => !/https?:\/\/\S+\s*$/.test(l) || l.replace(/https?:\/\/\S+/, '').replace(/^[・\s]*詳しい説明[:：]?\s*$/, '').trim()).join('\n').trim();
    if (notes.length > 1200) notes = notes.slice(0, 1200) + '…';
    const releaseUrl = 'https://github.com/games-desu/senseki-scan/releases/tag/v' + info.version;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: tm('アップデート'),
      message: tm('新しいバージョン v{0} があります（現在 v{1}）', info.version, app.getVersion()),
      detail: notes ? tm('更新内容:\n') + notes : undefined,
      buttons: [tm('今すぐ更新'), tm('あとで'), tm('このバージョンをスキップ'), tm('詳しい説明を見る')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) {
      updatingTo = info.version;
      showUpdateProgress({ transferred: 0, total: 0 });
      autoUpdater.downloadUpdate().catch(e => {
        showUpdateProgress(null);
        dialog.showMessageBox(win, { type: 'error', title: tm('アップデート'), message: tm('更新のダウンロードに失敗しました'), detail: String(e && e.message || e) });
      });
    } else if (response === 2) {
      fs.writeFileSync(updaterStatePath(), JSON.stringify({ skipVersion: info.version }));
    } else if (response === 3) {
      shell.openExternal(releaseUrl); // 「あとで」扱い（次回起動時にまた出る）
    }
  });
  autoUpdater.on('update-downloaded', async info => {
    showUpdateProgress(null);
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: tm('アップデート'),
      message: tm('v{0} のダウンロードが完了しました', info.version),
      buttons: [tm('再起動して更新'), tm('アプリ終了時に適用')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) { autoUpdater.quitAndInstall(); return; }
    if (win && !win.isDestroyed()) win.webContents.send('update-downloaded', info.version);
  });
  autoUpdater.on('error', e => console.error('autoUpdater:', e == null ? '' : (e.message || e)));
  autoUpdater.checkForUpdates().catch(() => {});
});
app.on('window-all-closed', () => app.quit());

// 辞書: 同梱(assets/templates.json) + ユーザー辞書(userData/templates-user.json)をセットごとに連結
ipcMain.handle('load-templates', async () => {
  const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, 'assets', 'templates.json'), 'utf8'));
  const userPath = path.join(app.getPath('userData'), 'templates-user.json');
  if (fs.existsSync(userPath)) {
    try {
      const user = JSON.parse(fs.readFileSync(userPath, 'utf8'));
      for (const [k, arr] of Object.entries(user.sets ?? {})) {
        if (!bundled.sets[k]) bundled.sets[k] = [];
        bundled.sets[k].push(...arr);
      }
    } catch (e) { console.error('user templates load failed:', e); }
  }
  return bundled;
});

// 将来の「教える」機能用: レビューでユーザーが確定したテンプレートをユーザー辞書へ追記
ipcMain.handle('append-user-templates', async (ev, sets) => {
  const userPath = path.join(app.getPath('userData'), 'templates-user.json');
  let user = { sets: {} };
  if (fs.existsSync(userPath)) {
    try { user = JSON.parse(fs.readFileSync(userPath, 'utf8')); } catch {}
  }
  for (const [k, arr] of Object.entries(sets ?? {})) {
    if (!user.sets[k]) user.sets[k] = [];
    user.sets[k].push(...arr);
  }
  fs.writeFileSync(userPath, JSON.stringify(user));
  return { ok: true, path: userPath };
});

// 設定・相手名履歴などの小さなユーザーデータ(userData/<key>.json)
ipcMain.handle('load-user-data', async (ev, key) => {
  if (!/^[a-z0-9-]+$/.test(key)) return null;
  const p = path.join(app.getPath('userData'), key + '.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
});
ipcMain.handle('save-user-data', async (ev, key, data) => {
  if (!/^[a-z0-9-]+$/.test(key)) return { ok: false };
  const p = path.join(app.getPath('userData'), key + '.json');
  fs.writeFileSync(p, JSON.stringify(data));
  if (key === 'settings') LANG = null; // 言語の切替を次のダイアログから反映
  return { ok: true, path: p };
});

ipcMain.handle('save-json', async (ev, defaultName, content) => {
  const { canceled, filePath } = await dialog.showSaveDialog(BrowserWindow.fromWebContents(ev.sender) || win, {
    title: tm('SENSEKI FEVER 用のファイルを保存'),
    defaultPath: defaultName,
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { ok: false };
  fs.writeFileSync(filePath, content, 'utf8');
  return { ok: true, path: filePath };
});

ipcMain.handle('save-csv', async (ev, defaultName, content) => {
  const { canceled, filePath } = await dialog.showSaveDialog(BrowserWindow.fromWebContents(ev.sender) || win, {
    title: tm('CSVを保存'),
    defaultPath: defaultName,
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return { ok: false };
  fs.writeFileSync(filePath, '﻿' + content, 'utf8'); // Excel向けBOM付きUTF-8
  return { ok: true, path: filePath };
});

// クリップボードへ書く（レンダラーの navigator.clipboard はウィンドウのフォーカス状態で失敗することがあるのでメイン側で確実に）
ipcMain.handle('copy-text', (ev, text) => {
  try { clipboard.writeText(String(text ?? '')); return { ok: true }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

// 外部リンク（バグ報告先・SENSEKI FEVERの一括登録ページ）
ipcMain.handle('open-external', (ev, url) => {
  if (/^https:[/][/]/.test(String(url))) shell.openExternal(String(url));
  return { ok: true };
});

// バグレポート等のテキスト保存
ipcMain.handle('save-text', async (ev, defaultName, content) => {
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: tm('レポートを保存'),
    defaultPath: defaultName,
    filters: [{ name: tm('テキスト'), extensions: ['txt'] }],
  });
  if (canceled || !filePath) return { ok: false };
  fs.writeFileSync(filePath, '﻿' + content, 'utf8');
  return { ok: true, path: filePath };
});

ipcMain.handle('app-version', () => app.getVersion());
ipcMain.handle('is-dev', () => !app.isPackaged); // 開発版だけに出す機能の見分け

// ---- ハイライト生成: 同梱ffmpeg（ffmpeg-static）で切り抜き・連結（実体は hl-ffmpeg.js）----
// 入力の動画パスは renderer が webUtils.getPathForFile で得たもの。出力先はユーザーがダイアログで選んだフォルダ配下。
const HLF = require('./hl-ffmpeg');
const sendProgress = (jobId, t, duration, note) => { if (win && !win.isDestroyed()) win.webContents.send('hl-progress', { jobId, t, duration, note }); };

ipcMain.handle('hl-ffmpeg-available', () => !!HLF.ffmpegPath());

ipcMain.handle('hl-pick-dir', async (ev, defaultPath) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: tm('ハイライトの保存先フォルダ'),
    defaultPath: defaultPath || app.getPath('videos'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (canceled || !filePaths || !filePaths[0]) return null;
  return filePaths[0];
});

// 1本切り抜く: {jobId, input, start, duration, out, crop:{x,y,w,h}|null, maxH}
ipcMain.handle('hl-cut', async (ev, job) => {
  const r = await HLF.cut(job, t => sendProgress(job.jobId, t, job.duration));
  return { ...r, path: job.out };
});

// 連結: {jobId, files:[...], out, transition:{type,duration}|null}
// transition 無し → 同一設定で切ったクリップを再エンコードなしで連結（つなぎ目はカット）
// transition 有り → xfade/acrossfade で重ねながら再エンコード
ipcMain.handle('hl-concat', async (ev, job) => {
  const tmp = app.getPath('temp');
  const r = job.transition
    ? await HLF.joinTransition(job.jobId, job.files, job.out, job.transition, (ratio, note) => sendProgress(job.jobId, ratio < 0 ? 0 : ratio, 1, note), tmp)
    : await HLF.concatCopy(job.jobId, job.files, job.out, tmp);
  return { ...r, path: job.out };
});

ipcMain.handle('hl-cancel', (ev, jobId) => ({ ok: HLF.cancel(jobId) }));
// バッジ画像（data URL の PNG）を一時フォルダへ保存してパスを返す
const hlTmpDir = () => { const d = path.join(app.getPath('temp'), 'senseki-scan-highlight'); fs.mkdirSync(d, { recursive: true }); return d; };
ipcMain.handle('hl-save-png', (ev, name, dataUrl) => {
  const m = /^data:image\/png;base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m || !/^[a-z0-9_-]+$/i.test(String(name))) return null;
  const p = path.join(hlTmpDir(), name + '.png');
  fs.writeFileSync(p, Buffer.from(m[1], 'base64'));
  return p;
});

// 一時クリップ置き場（ダイジェストだけ欲しいときの中間ファイル）
ipcMain.handle('hl-temp-dir', () => hlTmpDir());
ipcMain.handle('hl-remove', (ev, files) => {
  for (const f of files || []) { try { fs.unlinkSync(f); } catch {} }
  return { ok: true };
});
ipcMain.handle('hl-exists', (ev, p) => fs.existsSync(String(p)));
ipcMain.handle('hl-open-path', (ev, p) => { shell.openPath(String(p)); return { ok: true }; });


// ---- ラリー解析: 保存ファイル（userData/rally/<id>.json・形式は renderer/rally-store.js）と手直し画面 ----
// 解析は rally-runner.js を子プロセスで回して（中身は tools/rally-match.js）この保存先へ書く。パッケージ版の tools は resources/tools（extraResources）。
const RS = require('./renderer/rally-store.js');
const rallyDir = () => { const d = path.join(app.getPath('userData'), 'rally'); fs.mkdirSync(d, { recursive: true }); return d; };
const rallyFile = id => (typeof id === 'string' && /^[^\/:*?"<>|]+$/.test(id) && !id.startsWith('.')) ? path.join(rallyDir(), id + '.json') : null;
const readStore = p => { try { const s = JSON.parse(fs.readFileSync(p, 'utf8')); return s && s.kind === 'senseki-rally' ? s : null; } catch { return null; } };
const videoInfo = s => {
  const p = s.video && s.video.path;
  const ok = !!p && fs.existsSync(p);
  return { videoOk: ok, videoUrl: ok ? pathToFileURL(p).href : null };
};
ipcMain.handle('rally-list', () => {
  const d = rallyDir();
  return fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => {
    const s = readStore(path.join(d, f));
    return s && { id: f.slice(0, -5), name: s.video.name, updatedAt: s.updatedAt, matches: s.matches.length, ...RS.counts(s) };
  }).filter(Boolean).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
});
ipcMain.handle('rally-load', (ev, id) => {
  const p = rallyFile(id); const s = p && readStore(p);
  return s ? { ok: true, store: s, ...videoInfo(s) } : { ok: false };
});
// 書きかけで落ちても壊れないよう、一時ファイルに書いてから置き換える
ipcMain.handle('rally-save', (ev, id, store) => {
  const p = rallyFile(id);
  if (!p || !store || store.kind !== 'senseki-rally') return { ok: false, error: 'bad id' };
  try {
    fs.writeFileSync(p + '.tmp', JSON.stringify(store));
    fs.renameSync(p + '.tmp', p);
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
// 別の場所にある保存ファイル（tools で作ったもの・別PCから持ってきたもの）を取り込む
ipcMain.handle('rally-import', async ev => {
  const { canceled, filePaths } = await dialog.showOpenDialog(BrowserWindow.fromWebContents(ev.sender) || win, {
    title: tm('ラリー解析の保存ファイル'), properties: ['openFile', 'multiSelections'], filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled) return { ok: false, ids: [] };
  const ids = [];
  for (const f of filePaths) {
    const s = readStore(f); if (!s) continue;
    const id = path.basename(f, '.json').replace(/[\/:*?"<>|]/g, '_');
    fs.writeFileSync(path.join(rallyDir(), id + '.json'), JSON.stringify(s));
    ids.push(id);
  }
  return { ok: true, ids };
});
// 録画の場所が変わったとき（別PC・移動）に選び直す
ipcMain.handle('rally-pick-video', async (ev, id) => {
  const p = rallyFile(id); const s = p && readStore(p);
  if (!s) return { ok: false };
  const { canceled, filePaths } = await dialog.showOpenDialog(BrowserWindow.fromWebContents(ev.sender) || win, {
    title: tm('録画ファイル'), defaultPath: s.video.name, properties: ['openFile'], filters: [{ name: 'Video', extensions: ['mp4', 'mkv', 'mov', 'webm'] }],
  });
  if (canceled || !filePaths[0]) return { ok: false };
  s.video.path = filePaths[0];
  fs.writeFileSync(p, JSON.stringify(s));
  return { ok: true, path: filePaths[0], ...videoInfo(s) };
});
let rallyWin = null;
ipcMain.handle('rally-open', (ev, id) => {
  const query = id ? { id: String(id) } : {};
  if (rallyWin && !rallyWin.isDestroyed()) { rallyWin.loadFile(path.join(__dirname, 'renderer', 'rally-edit.html'), { query }); rallyWin.focus(); return { ok: true }; }
  const { maximized, ...bounds } = restoreBounds('rally', 1400, 980);
  rallyWin = new BrowserWindow({
    ...bounds, title: 'SENSEKI SCAN — ' + tm('ラリー解析'),
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  trackBounds('rally', rallyWin, bounds);
  if (maximized) rallyWin.maximize();
  rallyWin.setMenuBarVisibility(false);
  rallyWin.loadFile(path.join(__dirname, 'renderer', 'rally-edit.html'), { query });
  rallyWin.on('closed', () => { rallyWin = null; });
  return { ok: true };
});

// ---- ラリー解析の実行（録画 → 保存ファイル）----
// 重いので rally-runner.js を ELECTRON_RUN_AS_NODE の子プロセスで回す。ffmpeg はハイライト生成と同じ同梱品（SENSEKI_FFMPEG で tools に渡す）。
// 一度に1本だけ。進捗は 'rally-progress' で頼んだ画面へ送る。
// パッケージ版は extraResources で resources/tools に置く（asar の外。farball.js が自分自身を Worker で起動するため）
const RALLY_TOOLS = app.isPackaged ? path.join(process.resourcesPath, 'tools') : path.join(__dirname, '..', 'tools');
let rallyJob = null;   // { child, id, sender, stderr }
ipcMain.handle('rally-can-analyze', () => fs.existsSync(path.join(RALLY_TOOLS, 'rally-match.js')) && !!HLF.ffmpegPath());
// 録画を選ぶ。同じ名前の保存ファイルがあれば、手直し済みのポイント数も返す（上書きの確認用）
ipcMain.handle('rally-analyze-pick', async ev => {
  const { canceled, filePaths } = await dialog.showOpenDialog(BrowserWindow.fromWebContents(ev.sender) || win, {
    title: tm('録画ファイル'), defaultPath: app.getPath('videos'), properties: ['openFile'], filters: [{ name: 'Video', extensions: ['mp4', 'mkv', 'mov', 'webm'] }],
  });
  if (canceled || !filePaths[0]) return { ok: false };
  const video = filePaths[0];
  const id = path.basename(video, path.extname(video)).replace(/[\/:*?"<>|]/g, '_');
  const s = readStore(rallyFile(id));
  return { ok: true, video, id, exists: !!s, done: s ? RS.counts(s).done : 0 };
});
ipcMain.handle('rally-analyze-start', (ev, video) => {
  if (rallyJob) return { ok: false, error: tm('ほかの録画を解析中です') };
  if (!video || !fs.existsSync(video)) return { ok: false, error: tm('録画ファイルが見つかりません') };
  const id = path.basename(video, path.extname(video)).replace(/[\/:*?"<>|]/g, '_');
  const out = rallyFile(id);
  if (!out) return { ok: false, error: 'bad id' };
  const workDir = path.join(app.getPath('userData'), 'rally-work', id);
  const { fork } = require('child_process');
  const child = fork(path.join(__dirname, 'rally-runner.js'), [], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SENSEKI_TOOLS: RALLY_TOOLS, SENSEKI_APP_DIR: __dirname, SENSEKI_FFMPEG: HLF.ffmpegPath() },
    silent: true,
  });
  const job = rallyJob = { child, id, sender: ev.sender, stderr: '', finished: false };
  const send = m => { if (!job.sender.isDestroyed()) job.sender.send('rally-progress', { id, ...m }); };
  child.stdout.on('data', () => {});   // 読み捨て（詰まらないように）
  child.stderr.on('data', d => { job.stderr = (job.stderr + d).slice(-4000); });
  child.on('message', m => {
    if (m.type === 'done' || m.type === 'error') job.finished = true;
    send(m);
  });
  child.on('exit', code => {
    if (rallyJob === job) rallyJob = null;
    if (!job.finished) send(job.canceled ? { type: 'canceled' } : { type: 'error', error: tm('解析が途中で止まりました'), detail: job.stderr });
  });
  child.send({ video, workDir, out });
  return { ok: true, id };
});
ipcMain.handle('rally-analyze-cancel', () => {
  if (!rallyJob) return { ok: false };
  rallyJob.canceled = true;
  rallyJob.child.kill();
  return { ok: true };
});
app.on('will-quit', () => { if (rallyJob) rallyJob.child.kill(); });
