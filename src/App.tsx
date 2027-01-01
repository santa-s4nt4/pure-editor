import { For, Show, createEffect, createMemo, createSelector, createSignal, onCleanup, onMount } from 'solid-js';
import { openUrl } from '@tauri-apps/plugin-opener';
import { invoke } from '@tauri-apps/api/core';
import { EditorView } from '@codemirror/view';
import { Transaction } from '@codemirror/state';
import { createEditor } from './lib/editor';
import { isExternalUrl, noteTitle, pagePath, toMarkdown, type Reference } from './lib/transformer';
import { StorageManager, switchLocation, createBackend, loadSettings, persistSettings, persistLastFile, relocateImages, safeRelativePath, ios, mobile, native, type Note, type Settings } from './lib/storage';
import { workspaceChannel, workspaceLock } from './lib/workspace';
import { scrollIndicator } from './lib/scrollbar';
import { titlePreview } from './lib/title-preview';
import { NavigationHistory, type Visit } from './lib/navigation';
import { filenameTitle, isConflictCopy } from './lib/note-filenames';
import { articleOutline, type OutlineHeading } from './lib/outline';
import { TouchSwipe, rowActionWidth, rowSwipeOffset, touchHistoryProgress } from './lib/touch-gestures';
import { HistorySwipe, outlineScrollsArticle, wheelDistance } from './lib/gestures';
import { PaperNotebook, isPaperPath } from './lib/paper-notebook';
import { createPaperClient } from './lib/paper-native';
import type { PaperClient, PaperFile } from './lib/paper-client';
import FolderSettings, { rememberFolder } from './components/FolderSettings';
import { FolderBackend, folderStateStore, locationKey, pickFolder, type Folder } from './lib/folder-backend';
import { FolderStorage, type FolderStatus } from './lib/folder-storage';
import { executeFolderCopy, type FolderCopyPlan } from './lib/folder-copy';
import PaperSettings from './components/PaperSettings';
import ImageViewer from './components/ImageViewer';
import AnimatedWordmark from './components/AnimatedWordmark';
import PublicationIcon from './components/PublicationIcon';
import { Typeset } from './components/Typeset';
import { version } from '../package.json';
import { ArticlePublisher, GitHubRepository, loadGithubToken, saveGithubToken, targetKey, validatePublishingTarget } from './lib/github-publisher';

type PaletteAction = { id: string; label: string; detail: string; kind: 'note' | 'action'; run(): void | Promise<void> };
const tagNames = (note: Note) => [note.title, ...note.tags].map(name => name.normalize('NFC'));
// iPhone では表示範囲の先まで用意し、末尾が近づくたびに続きを追加する。
const pageSize = 48;
function nearEnd(element: HTMLElement) {
  return element.scrollHeight - element.scrollTop < element.clientHeight * 2;
}

const introduction = '# 余白から、はじめる。\n\n考えていることを、ひとつずつ。\n言葉にすると、少しだけ輪郭が見えてくる。\n\npure は、書くための静かな場所です。\n\n⌘ L でノートを探す。⌘ N で新しく書く。\n[思いついたこと] のように囲めば、タグになります。\n同じタグの文章を、まとめて見返せます。\n\n画像を置く。動画の URL を貼る。\n書いたものは、ふつうの Markdown として残ります。\n';

async function openFolder(folder: Folder, connecting: boolean, owner = 'main') {
  const manager = new FolderStorage(folder, new FolderBackend(folder.id, folder.identity), await folderStateStore(folder), owner);
  await manager.initialize(connecting);
  return manager;
}

type Startup = { settings: Settings; manager?: FolderStorage };

export default function App(props: { initialArticle?: string } = {}) {
  if (!native || !ios) return <Workspace {...props} />;

  // Keep the editor, its shortcuts, imports and local welcome note out of the
  // iOS setup flow. A saved bookmark can still open its own offline cache.
  const [startup, setStartup] = createSignal<Startup>();
  const [previous, setPrevious] = createSignal<Settings>();
  const [working, setWorking] = createSignal(false);
  const [error, setError] = createSignal('');
  onMount(async () => {
    try {
      const current = await loadSettings();
      if (current.external) setStartup({ settings: current });
      else {
        document.documentElement.dataset.theme = current.theme ?? 'auto';
        setPrevious(current);
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  });
  const choose = async () => {
    const current = previous();
    if (!current || working()) return;
    setWorking(true); setError('');
    try {
      const folder = await pickFolder();
      if (!folder) return;
      const manager = await openFolder(folder, true);
      const settings = await persistSettings(switchLocation(current, folder), current);
      sessionStorage.removeItem('pure-restore-visit');
      setStartup({ settings, manager });
    } catch (e) {
      setError(String(e).includes('PURE_RECONNECT') ? 'アクセスできません。フォルダを選び直してください。' : e instanceof Error ? e.message : String(e));
    } finally { setWorking(false); }
  };
  return <Show when={startup()} keyed fallback={
    <main class="folder-start" aria-label="pure">
      <section>
        <AnimatedWordmark active={!working()} />
        <Show when={previous()} fallback={<Show when={error()}>
          <button type="button" class="save-button" onClick={() => location.reload()}>設定を読み直す</button>
        </Show>}>
          <h1>記事の保存先</h1>
          <p>「ファイル」で Dropbox または iCloud Drive のフォルダを選んでください。Mac と共有する場合は、同じフォルダを選びます。</p>
          <button type="button" class="save-button" disabled={working()} onClick={choose}>{working() ? '確認しています…' : 'フォルダを選ぶ'}</button>
          <details><summary>保存先が見つからないとき</summary>
            <p>「ファイル」の「ブラウズ」→「…」→「編集」で保存先を有効にしてください。Dropbox でフォルダを選べない場合は iCloud Drive をお使いください。</p>
          </details>
        </Show>
        <Show when={error()}><p role="alert" class="settings-error">{error()}</p></Show>
      </section>
    </main>
  }>{start => <Workspace initialArticle={start.manager ? undefined : props.initialArticle} startup={start} />}</Show>;
}

function Workspace(props: { initialArticle?: string; startup?: Startup }) {
  // A child keeps its own recovery journal, including across a webview reload.
  const recoverySession = props.initialArticle ? sessionStorage.getItem('pure-recovery-session') || crypto.randomUUID() : '';
  if (recoverySession) sessionStorage.setItem('pure-recovery-session', recoverySession);
  const [paperClient, setPaperClient] = createSignal<PaperClient>();
  const [paperConnected, setPaperConnected] = createSignal(false);
  const [paperStatus, setPaperStatus] = createSignal('未接続');
  const [paperMatches, setPaperMatches] = createSignal<PaperFile[]>([]);
  let paperNotebook: PaperNotebook | undefined;
  let paperFileInput!: HTMLInputElement;
  let pendingPaperFile: File | undefined;
  const [ready, setReady] = createSignal(false);
  const [visibilityFilter, setVisibilityFilter] = createSignal<'all' | 'public' | 'private'>('all');
  const [githubToken, setGithubToken] = createSignal('');
  const [tokenDraft, setTokenDraft] = createSignal('');
  const [articleMenuError, setArticleMenuError] = createSignal('');
  const [publishStatus, setPublishStatus] = createSignal('GitHub は未接続です');
  let publisher: ArticlePublisher | undefined;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let publishingPaused = false;
  const [notes, setNotes] = createSignal<Note[]>([]);
  const [activePath, setActivePath] = createSignal('');
  const [home, setHome] = createSignal(!props.initialArticle);
  const currentArticle = createMemo(() => notes().find(note => note.path === activePath()));
  const articleIsPublic = createMemo(() => currentArticle()?.publication?.visibility === 'public');
  const [homeQuery, setHomeQuery] = createSignal('');
  const [homeTag, setHomeTag] = createSignal('');
  const [homeLimit, setHomeLimit] = createSignal(pageSize);
  const [paletteLimit, setPaletteLimit] = createSignal(pageSize);
  const [activeTitle, setActiveTitle] = createSignal('');
  const [deleted, setDeleted] = createSignal<{ path: string; backup: string; fromHome?: boolean } | null>(null);
  const [swipedRow, setSwipedRow] = createSignal<{ path: string; offset: number; dragging: boolean; full: boolean } | null>(null);
  const isSwiped = createSelector(createMemo(() => swipedRow()?.path));
  const rowSwipe = (path: string) => isSwiped(path) ? swipedRow() : null;
  const [viewerImage, setViewerImage] = createSignal<HTMLImageElement>();
  const [palette, setPalette] = createSignal(false);
  const [screen, setScreen] = createSignal<'notes' | 'settings'>('notes');
  const [query, setQuery] = createSignal('');
  const [selected, setSelected] = createSignal(0);
  const isSelected = createSelector(selected);
  const [settings, setSettings] = createSignal<Settings | null>(null);
  const [draft, setDraft] = createSignal<Settings | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [folderStatus, setFolderStatus] = createSignal<FolderStatus>();
  const [settingsError, setSettingsError] = createSignal('');
  const [startupError, setStartupError] = createSignal('');
  const [swipeHint, setSwipeHint] = createSignal<{ side: -1 | 1; progress: number; available: boolean; committed: boolean } | null>(null);
  const [outline, setOutline] = createSignal<OutlineHeading[]>([]);
  const [outlineCurrent, setOutlineCurrent] = createSignal<number | null>(null);
  const [outlineGutter, setOutlineGutter] = createSignal(0);
  const outlineLevel = createMemo(() => Math.min(6, ...outline().map(heading => heading.level)));
  const existingTags = createMemo(() => notes().flatMap(note => note.tags));
  let paper!: HTMLElement;
  let host!: HTMLDivElement;
  let homeScroller!: HTMLDivElement;
  let dialog!: HTMLDialogElement;
  let searchInput: HTMLInputElement | undefined;
  let editor: ReturnType<typeof createEditor> | undefined;
  let storage!: StorageManager;
  const articleWarning = createMemo(() => {
    if (!folderStatus() || !(storage instanceof FolderStorage)) return '';
    switch (storage.articleState(activePath())) {
      case 'cached': return '共有先を確認できないため、端末に残っている記事を表示しています。変更は端末に保護します。';
      case 'pending': return '端末の下書きを表示しています。設定の「保存先」から反映を再試行できます。';
      case 'conflict': return '端末の下書きを表示しています。再読み込みで共有先の変更を確認できます。';
      default: return '';
    }
  });
  let unlistenStorage: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let saveTask: Promise<void> = Promise.resolve();
  let pendingSave: { storage: StorageManager; version: { text: string }; text: string; task: Promise<void> } | undefined;
  let navigationTask: Promise<void> = Promise.resolve();
  let dirty = false;
  let loadedVersion = { text: '' };
  let disposed = false;
  let refreshing = false;
  let creating = false;
  let clearOutline: (() => void) | undefined;
  let measureOutline = () => {};
  const history = new NavigationHistory();
  let navigatingHistory = false;
  let pendingTravel: number | null = null;
  let clickTimer: ReturnType<typeof setTimeout> | undefined;
  let doubleClickDelay = 500;
  let workspace: ReturnType<typeof workspaceChannel> | undefined;
  createEffect(() => {
    const theme = (palette() && screen() === 'settings' ? draft()?.theme : settings()?.theme) ?? 'auto';
    document.documentElement.dataset.theme = theme;
    if (native && !mobile) void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().setTheme(theme === 'auto' ? null : theme)).catch(error => report(String(error)));
  });

  function currentVisit(): Visit {
    const selection = editor?.view.state.selection.main;
    return home() || !editor ? { kind: 'home', tag: homeTag(), query: homeQuery(), scroll: homeScroller.scrollTop, limit: homeLimit() } : { kind: 'note', path: activePath(), anchor: selection?.anchor, head: selection?.head, scroll: editor?.view.scrollDOM.scrollTop };
  }
  async function travel(direction: number) {
    if (navigatingHistory) { pendingTravel = direction; return; }
    navigatingHistory = true;
    try {
      await navigationTask; await flush();
      const visit = history.move(direction, currentVisit(), visit => visit.kind === 'home' || notes().some(note => note.path === visit.path));
      if (!visit) return;
      if (visit.kind === 'home') await goHome(visit.tag ?? '', visit);
      else await openNote(visit.path!, visit);
    } catch (error) { report(String(error)); }
    finally {
      navigatingHistory = false;
      if (pendingTravel !== null) { const next = pendingTravel; pendingTravel = null; void travel(next); }
    }
  }

  const report = (text: string) => {
    setMessage(text);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => setMessage(''), 7000);
  };
  const journalKey = (path: string) => `pure-recovery:${locationKey(settings())}:${path}${recoverySession ? `:${recoverySession}` : ''}`;
  const remember = (text: string) => {
    try {
      const key = journalKey(activePath());
      if (storage instanceof FolderStorage) localStorage.setItem('base:' + key, storage.baseline(activePath()) ?? 'absent');
      localStorage.setItem(key, text);
    }
    catch { report('一時保存領域がいっぱいです。⌘ S で保存してください。'); }
  };
  function clearJournal(key: string) {
    localStorage.removeItem(key); localStorage.removeItem('base:' + key);
  }
  let notesReload = 0;
  async function reloadNotes(checkDisk = true) {
    const request = ++notesReload; const current = storage;
    const next = await current.listNotes(checkDisk);
    if (!disposed && request === notesReload && current === storage) setNotes(previous =>
      previous.length === next.length && previous.every((note, i) => note === next[i]) ? previous : next);
  }
  async function restoreRenamedDrafts(manager: StorageManager) {
    if (manager !== storage || disposed) return;
    for (const [from, to] of Object.entries(manager.renamedPaths)) {
      const oldKey = journalKey(from); const newKey = journalKey(to);
      const recovered = localStorage.getItem(oldKey);
      if (recovered !== null && localStorage.getItem(newKey) === null) { localStorage.setItem(newKey, recovered); localStorage.removeItem(oldKey); }
    }
    const current = settings();
    if (current?.lastFile) {
      const path = manager.resolvePath(current.lastFile);
      if (path !== current.lastFile) { setSettings({ ...current, lastFile: path }); await persistLastFile(path, settings()!); }
    }
  }
  async function welcomeIfEmpty(manager: StorageManager) {
    if (manager !== storage || disposed || manager.hasHistory || notes().length) return;
    const path = await manager.createNote('はじめに');
    await manager.saveNamedNote(path, introduction);
    await reloadNotes();
  }
  async function makeStorage(current: Settings, connecting = false) {
    if (current.external) return openFolder(current.external, connecting, recoverySession || 'main');
    if (native && ios) throw new Error('記事の保存先を選んでください。');
    const manager = new StorageManager(await createBackend(current));
    await manager.initialize();
    return manager;
  }
  function bindStorage(manager: StorageManager) {
    unlistenStorage?.();
    storage = manager;
    setFolderStatus(undefined);
    const off = manager instanceof FolderStorage ? manager.onStatus(status => {
      const before = folderStatus();
      setFolderStatus(status);
      if (status.conflicts > (before?.conflicts ?? 0)) report('競合あり。外部の原本を残しました。設定の「保存先」から別名で復元できます。');
      else if (status.pending > (before?.pending ?? 0)) report('端末に保存・反映待ち。設定の「保存先」から再試行できます。');
      else if (status.reconnect && !before?.reconnect) report(status.detail);
    }) : undefined;
    const stop = manager.onChange(() => {
      workspace?.post('files', locationKey(settings()));
      if (ready()) void reloadNotes(false).catch(error => report(String(error)));
      if (!publisher || publishingPaused || !ready()) return;
      if (manager instanceof FolderStorage && !manager.publishPaths.size) return;
      clearTimeout(publishTimer); setPublishStatus('公開同期を待っています');
      publishTimer = setTimeout(() => { void syncPublished().catch(() => undefined); }, 1500);
    });
    unlistenStorage = () => { stop(); off?.(); };
  }
  function connectPublisher() {
    const current = settings();
    publisher = native && githubToken() && current?.githubRepository ? new ArticlePublisher(new GitHubRepository(current.githubRepository, current.githubBranch || 'main', githubToken())) : undefined;
    setPublishStatus(publisher ? '公開同期を待っています' : 'GitHub は未接続です');
  }
  async function syncPublished(manual = false) {
    const current = publisher;
    const currentStorage = storage;
    if (!current || publishingPaused || disposed) return;
    const targets = currentStorage instanceof FolderStorage && !manual ? new Set(currentStorage.publishPaths) : undefined;
    if (targets?.size === 0) return;
    setPublishStatus('公開先を更新しています');
    try {
      await workspaceLock(`pure-publish:${targetKey(current.remote.repository, current.remote.branch)}`, async () => {
        if (current !== publisher || currentStorage !== storage || publishingPaused || disposed) return;
        await currentStorage.reloadSharedState(); await current.sync(currentStorage, targets);
        if (currentStorage instanceof FolderStorage && targets) for (const path of targets) currentStorage.publishPaths.delete(path);
      });
      if (current === publisher) setPublishStatus('公開先は最新です');
    }
    catch (error) { if (current === publisher) setPublishStatus(`公開先の更新待ち：${error instanceof Error ? error.message : String(error)}`); throw error; }
  }
  async function changePublication(path: string, visibility: 'public' | 'private') {
    if (!publisher) { showSettings(); report('GitHub 公開の接続情報を設定してください。'); return; }
    await flush(); path = storage.resolvePath(path);
    const previous = storage instanceof FolderStorage ? await storage.inspect(path) : (await storage.listNotes()).find(note => note.path === path)?.publication;
    if (previous && targetKey(previous.repository, previous.branch) !== targetKey(publisher.remote.repository, publisher.remote.branch)) throw new Error(`この記事の公開先は ${previous.repository}（${previous.branch}）です。設定を元の公開先に戻してから操作してください。`);
    const intent = await publisher.intent(storage, path, visibility);
    await storage.setPublication(path, intent);
    await reloadNotes();
    await syncPublished();
    report(visibility === 'public' ? '指定した公開用リポジトリに保存しました。' : '公開用リポジトリから取り下げました。過去の Git 履歴は残ります。');
  }
  async function toggleArticlePublication() {
    if (busy() || home() || isPaperPath(activePath())) return;
    setBusy(true); setArticleMenuError('');
    try { await changePublication(activePath(), articleIsPublic() ? 'private' : 'public'); }
    catch (error) { setArticleMenuError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  let articleChecks: ReturnType<typeof setTimeout>[] = [];
  async function reloadActiveArticle(mode: 'automatic' | 'manual' | 'followup' = 'automatic') {
    if (!editor || dirty || editor.view.composing || !activePath()) return;
    const current = editor;
    const manager = storage;
    const doc = current.view.state.doc;
    const previousPath = activePath();
    const unchanged = () => !disposed && manager === storage && current === editor && activePath() === previousPath
      && !dirty && !current.view.composing && current.view.state.doc === doc;
    const path = manager.resolvePath(previousPath);
    const folder = manager instanceof FolderStorage && !isPaperPath(path) ? manager : undefined;
    const before = folder?.articleState(path);
    const content = folder ? await folder.readNote(path, unchanged, mode !== 'automatic') : await manager.readNote(path);
    if (!unchanged()) return;
    const resolved = manager.resolvePath(path);
    if (resolved !== previousPath) {
      setActivePath(resolved); history.renamePaths(value => storage.resolvePath(value));
      updateTitle(content ?? current.view.state.doc.toString());
    }
    if (content === null) { await goHome(); return; }
    const changed = doc.toString() !== content && toMarkdown(doc.toString()) !== toMarkdown(content);
    if (changed) {
      const { anchor, head } = current.view.state.selection.main;
      refreshing = true;
      try {
        current.view.dispatch({
          changes: { from: 0, to: doc.length, insert: content },
          selection: { anchor: Math.min(anchor, content.length), head: Math.min(head, content.length) },
          annotations: Transaction.addToHistory.of(false),
        });
        loadedVersion.text = content;
        updateTitle(content);
      } finally { refreshing = false; }
    }
    if (folder) {
      const warning = articleWarning();
      if (mode === 'manual' || (mode === 'followup' && changed) || (warning && before !== folder.articleState(resolved))) {
        const retained = (before === 'pending' || before === 'conflict') && folder.status.records.some(r => r.path === path && r.archived);
        report(warning || (retained ? '共有先の記事を表示しました。端末の下書きは設定の「保存先」から復元できます。'
          : changed ? '共有先の記事を読み込みました。' : '共有先から取得した本文に変更はありません。'));
      }
      if (mode === 'manual') {
        // Files sometimes delivers a cached revision first. Follow up only
        // while this exact editor and document are still untouched.
        articleChecks.forEach(clearTimeout);
        articleChecks = changed ? [] : [2500, 8000].map(delay => setTimeout(() => {
          if (!unchanged() || busy() || home() || document.visibilityState !== 'visible') return;
          folder.refreshImages(new Set());
          void reloadActiveArticle('followup').catch(() => { /* The draft is still intact. */ });
        }, delay));
      }
      await reloadNotes(false);
    }
  }
  async function flush() {
    clearTimeout(timer);
    if (editor) await editor.pending();
    if (!editor || !dirty) { await saveTask; return; }
    const path = activePath();
    const text = editor.view.state.doc.toString();
    const currentStorage = storage;
    const version = loadedVersion;
    if (pendingSave?.storage === currentStorage && pendingSave.version === version && pendingSave.text === text) { await pendingSave.task; return; }
    const key = journalKey(path);
    // 前の保存の失敗で、以後の保存を止めない。
    saveTask = saveTask.catch(() => undefined).then(async () => {
      const renamed = await currentStorage.saveNamedNote(path, text, version.text);
      if (currentStorage !== storage) return;
      if (activePath() === path && renamed !== path) {
        setActivePath(renamed); history.renamePaths(value => currentStorage.resolvePath(value));
        if (settings()) { setSettings({ ...settings()!, lastFile: renamed }); await persistLastFile(renamed, settings()!); }
        if (localStorage.getItem(key) === text) clearJournal(key);
        if (editor?.view.state.doc.toString() !== text) remember(editor!.view.state.doc.toString());
      }
      version.text = text;
      if (editor?.view.state.doc.toString() === text && activePath() === renamed) dirty = false;
      if (localStorage.getItem(key) === text) clearJournal(key);
    });
    const pending = { storage: currentStorage, version, text, task: saveTask };
    pendingSave = pending;
    try { await pending.task; }
    finally { if (pendingSave === pending) pendingSave = undefined; }
  }
  function autosave(text: string) {
    if (refreshing) return;
    dirty = true;
    updateTitle(text);
    remember(text);
    clearTimeout(timer);
    timer = setTimeout(() => void flush().catch(error => report(`保存できませんでした。${String(error)}`)), 2000);
  }
  function updateTitle(text: string) {
    const title = noteTitle(text, filenameTitle(activePath()) || '無題');
    if (native && !mobile && activeTitle() !== title) void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title)).catch(error => report(String(error)));
    if (activeTitle() !== title || document.title !== `${title} — pure`) {
      setActiveTitle(title); document.title = `${title} — pure`;
    }
    if (!mobile) { setOutline(articleOutline(text)); measureOutline(); }
  }
  function bindOutline(view: EditorView) {
    if (mobile) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const bounds = view.contentDOM.getBoundingClientRect();
      setOutlineGutter(Math.max(0, bounds.left - host.getBoundingClientRect().left - 12));
      const top = view.scrollDOM.getBoundingClientRect().top + 80;
      let current = outline()[0]?.from ?? null;
      for (const heading of outline()) {
        const position = Math.min(heading.from, view.state.doc.length);
        if (view.documentTop + view.lineBlockAt(position).top > top) break;
        current = heading.from;
      }
      setOutlineCurrent(current);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measureOutline = schedule;
    const observer = new ResizeObserver(schedule); observer.observe(view.contentDOM);
    view.scrollDOM.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    schedule();
    clearOutline = () => {
      cancelAnimationFrame(frame); observer.disconnect();
      view.scrollDOM.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule);
      measureOutline = () => {};
    };
  }
  function jumpToHeading(heading: OutlineHeading) {
    if (!editor) return;
    const view = editor.view;
    const line = view.state.doc.lineAt(Math.min(heading.from, view.state.doc.length));
    const prefix = /^(?: {0,3}#{1,6}[ \t]+)/.exec(line.text)?.[0].length ?? 0;
    const position = line.from + prefix;
    view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'start', yMargin: 72 }) });
    view.focus(); setOutlineCurrent(heading.from); measureOutline();
  }
  async function openNote(path: string, restore?: Visit) {
    const next = navigationTask.catch(() => undefined).then(async () => {
      await flush();
      const text = await storage.readNote(path);
      path = storage.resolvePath(path);
      if (text === null) {
        await reloadNotes(); closePalette();
        if (!editor) await goHome();
        report('この記事は削除または移動されています。一覧を更新しました。');
        return;
      }
      if (!restore) history.push({ kind: 'note', path }, currentVisit());
      clearOutline?.(); clearOutline = undefined; editor?.destroy();
      setSwipedRow(null); setHome(false);
      setActivePath(path);
      loadedVersion = { text };
      const recovered = localStorage.getItem(journalKey(path));
      if (storage instanceof FolderStorage) {
        const base = localStorage.getItem('base:' + journalKey(path));
        if (recovered !== null && base) storage.resumeDraft(path, base);
        await reloadNotes(false);
      }
      updateTitle(recovered ?? text);
      editor = createEditor({ parent: host, text: recovered ?? text, storage, imagesAllowed: !isPaperPath(path), tags: existingTags, onChange: autosave, onReference: followReference, onError: report, onSave: () => void flush().then(() => report(isPaperPath(path) ? `ローカルに保存しました。${paperStatus()}` : folderStatus()?.label ?? '保存しました。')).catch(error => report(String(error))) });
      bindOutline(editor.view);
      dirty = recovered !== null && recovered !== text;
      if (dirty) timer = setTimeout(() => void flush().catch(error => report(String(error))), 2000);
      else clearJournal(journalKey(path));
      if (settings()) setSettings({ ...settings()!, lastFile: path });
      closePalette();
      if (articleWarning()) report(articleWarning());
      if (!mobile) editor.view.focus();
      if (restore) {
        editor.view.dispatch({ selection: { anchor: Math.min(restore.anchor ?? 0, editor.view.state.doc.length), head: Math.min(restore.head ?? restore.anchor ?? 0, editor.view.state.doc.length) } });
        const current = editor;
        requestAnimationFrame(() => { if (editor === current) current.view.scrollDOM.scrollTop = restore.scroll ?? 0; });
      }
      if (settings()) await persistLastFile(path, settings()!);
    });
    navigationTask = next;
    return next;
  }
  async function goHome(tag = '', restore?: Visit) {
    await flush();
    if (!restore) history.push({ kind: 'home', tag }, currentVisit());
    setViewerImage(undefined);
    clearOutline?.(); clearOutline = undefined; editor?.destroy(); editor = undefined; dirty = false;
    setHomeLimit(restore?.limit ?? pageSize);
    setSwipedRow(null); setActivePath(''); setHome(true); setHomeTag(tag); setHomeQuery(restore?.query ?? '');
    document.title = tag ? `${tag} — pure` : 'pure'; closePalette();
    await reloadNotes(!mobile && !(storage instanceof FolderStorage));
    if (storage instanceof FolderStorage) refreshCloud();
    requestAnimationFrame(() => { if (home()) homeScroller.scrollTop = restore?.scroll ?? 0; });
  }
  async function newPage() {
    if (creating || !ready()) return;
    creating = true;
    try {
      await flush();
      const path = await storage.createNote('無題');
      await storage.saveNote(path, '# \n\n'); await openNote(path);
      editor?.view.dispatch({ selection: { anchor: 2 } }); editor?.view.focus();
    } finally { creating = false; }
  }
  async function deleteArticle(path: string) {
    if (busy() || !ready()) return;
    setBusy(true);
    try {
      await flush(); path = storage.resolvePath(path);
      const publication = storage instanceof FolderStorage ? await storage.inspect(path) : (await storage.listNotes()).find(note => note.path === path)?.publication;
      if (publication) {
        if (!publisher) throw new Error('公開済み記事は、GitHub に接続して取り下げてから削除してください。');
        await changePublication(path, 'private');
      }
      const fromHome = home(); const backup = await storage.deleteNote(path);
      clearJournal(journalKey(path)); setDeleted({ path, backup, fromHome }); setSwipedRow(null);
      if (!fromHome && activePath() === path) await goHome();
      else await reloadNotes();
      report('記事を削除しました。');
    } catch (error) { setSwipedRow(null); setArticleMenuError(String(error)); report(String(error)); }
    finally { setBusy(false); }
  }
  async function deleteCurrent() {
    if (!editor || home() || palette() || busy()) return;
    await deleteArticle(activePath());
  }
  async function restoreDeleted() {
    const entry = deleted(); if (!entry) return;
    try {
      await storage.restoreNote(entry.path, entry.backup); setDeleted(null); setMessage('');
      if (entry.fromHome) await reloadNotes(); else await openNote(entry.path);
    }
    catch (error) { report(String(error)); }
  }
  async function followReference(reference: Reference) {
    try {
      if (reference.kind === 'tag' || reference.kind === 'page') {
        await flush(); await reloadNotes(!mobile);
        if (notes().filter(note => tagNames(note).includes(reference.value.normalize('NFC'))).length > 1) await goHome(reference.value);
        return;
      }
      if (reference.kind === 'url') {
        if (!isExternalUrl(reference.value)) return;
        if (native) await openUrl(reference.value);
        else window.open(reference.value, '_blank', 'noopener,noreferrer');
        return;
      }
    } catch (error) { report(String(error)); }
  }
  async function createPaperNotebook(manager: StorageManager) {
    const notebook = new PaperNotebook(manager instanceof FolderStorage ? manager.device : manager.backend, paperClient() ?? null, () => {
      if (manager !== storage) return;
      workspace?.post('files', locationKey(settings()));
      void reloadNotes().catch(error => report(String(error)));
    }, status => {
      if (manager !== storage) return;
      setPaperStatus(status);
      if (/失敗|変更があります|接続してください/.test(status)) report(status);
    });
    await notebook.initialize();
    manager.setPaperNotebook(notebook); return notebook;
  }
  async function openPaper(path: string, original?: File) {
    if (!paperClient()?.connected || !paperNotebook) throw new Error('設定から Dropbox Paper に接続してください。');
    await flush();
    const exported = await paperClient()!.export(path);
    const file = original ?? (pendingPaperFile?.name === exported.file.name ? pendingPaperFile : undefined);
    const imported = await paperNotebook.attach(exported, file ? { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : undefined);
    pendingPaperFile = undefined; setPaperMatches([]);
    await reloadNotes(); await openNote(imported);
  }
  async function importPaperFile(file: File) {
    if (!/\.paper$/i.test(file.name)) return;
    pendingPaperFile = file;
    if (!paperClient()?.connected) { openPalette(); showSettings(); report('設定の Dropbox Paper から接続してください。会社側の許可が必要な場合があります。'); return; }
    if (file.size > 5 * 1024 * 1024) throw new Error('Paper の参照ファイルとしては大きすぎます。Dropbox 内のパスから開いてください。');
    const matches = await paperClient()!.findByName(file.name);
    if (!matches.length) throw new Error('同じ名前の Paper が見つかりません。⌘ L に Dropbox 内のフルパスを入力して開いてください。');
    if (matches.length === 1) { await openPaper(matches[0].id, file); return; }
    setPaperMatches(matches); openPalette(file.name);
  }
  function paperConnectionChanged() {
    setPaperConnected(paperClient()?.connected ?? false);
    if (paperConnected()) {
      setPaperStatus('接続済み');
      if (pendingPaperFile) void importPaperFile(pendingPaperFile).catch(error => report(String(error)));
      else void paperNotebook?.refresh().then(() => reloadNotes()).catch(error => report(String(error)));
    } else setPaperStatus('未接続。編集済みの本文はローカルに残っています');
  }
  async function recoverPaper() {
    if (!paperNotebook || !isPaperPath(activePath())) return;
    await flush();
    const path = activePath();
    await paperNotebook.reloadRemote(path); await openNote(path);
    report('ローカル版を .paper/backups に残し、Paper を読み直しました。');
  }
  async function openArticleWindow(path: string) {
    try {
      await flush(); path = storage.resolvePath(path);
      if (!navigator.locks || typeof BroadcastChannel === 'undefined') throw new Error('複数ウィンドウの編集に必要な機能を利用できません。macOS を更新してください。');
      const url = `/?article=${encodeURIComponent(path)}&workspace=${encodeURIComponent(locationKey(settings()))}`;
      if (!native) { window.open(url, '_blank', 'noopener,noreferrer'); return; }
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const child = new WebviewWindow(`article-${crypto.randomUUID()}`, { url, title: notes().find(note => note.path === path)?.title ?? 'pure', width: 900, height: 800, minWidth: 340, minHeight: 440, titleBarStyle: 'overlay', hiddenTitle: true, dragDropEnabled: false });
      void child.once('tauri://error', event => report(`別ウィンドウを開けませんでした。${String(event.payload)}`));
    } catch (error) { report(String(error)); }
  }
  function activateNote(event: MouseEvent, path: string) {
    clearTimeout(clickTimer);
    if (mobile || event.detail === 0) { void openNote(path).catch(error => report(String(error))); return; }
    if (event.detail > 1) return;
    clickTimer = setTimeout(() => { if (home() && !palette()) void openNote(path).catch(error => report(String(error))); }, doubleClickDelay + 30);
  }
  function openPalette(value = '') {
    setSwipedRow(null);
    if (value !== pendingPaperFile?.name) setPaperMatches([]);
    setArticleMenuError(''); setScreen('notes'); setQuery(value); setPaletteLimit(pageSize); setSelected(0); setPalette(true);
    // iOS のローカルファイルは変更通知と前面復帰時に更新済み。パレットのたびに全件を調べない。
    if (!mobile) void reloadNotes().catch(error => report(String(error)));
  }
  function closePalette() {
    setPalette(false);
    if (dialog.open) dialog.close();
    if (!home()) editor?.view.focus();
  }
  function showSettings() {
    setDraft({ ...settings()! }); setTokenDraft(githubToken()); setSettingsError(''); setScreen('settings');
  }
  const filtered = createMemo(() => {
    if (!palette() || screen() !== 'notes') return [];
    const value = query().trim().normalize('NFC').toLocaleLowerCase();
    if (!value) return notes();
    const tags = [...value.matchAll(/\[([^\]\n]+)\]/g)].map(match => match[1]);
    const words = value.replace(/\[[^\]\n]+\]/g, ' ').trim().split(/\s+/).filter(Boolean);
    return notes().filter(note => tags.every(tag => tagNames(note).some(t => t.toLocaleLowerCase() === tag)) && words.every(word => `${note.title} ${note.excerpt} ${note.tags.join(' ')}`.normalize('NFC').toLocaleLowerCase().includes(word)));
  });
  const homeNotes = createMemo(() => {
    const value = homeQuery().trim().toLocaleLowerCase();
    const tag = homeTag().normalize('NFC');
    const filter = visibilityFilter();
    if (!value && !tag && filter === 'all') return notes();
    return notes().filter(note => (filter === 'all' || (note.publication?.visibility ?? 'private') === filter)
      && (!tag || tagNames(note).includes(tag))
      && (!value || `${note.title} ${note.tags.join(' ')}`.toLocaleLowerCase().includes(value)));
  });
  const visibleNotes = createMemo(() => mobile ? homeNotes().slice(0, homeLimit()) : homeNotes());
  const actions = createMemo<PaletteAction[]>(() => {
    if (!palette() || screen() !== 'notes') return [];
    publishStatus();
    const value = query().trim();
    const result: PaletteAction[] = filtered().map(note => ({ id: note.path, label: note.title,
      detail: isConflictCopy(note.path) ? '競合コピー' : note.tags.join('  ') || note.excerpt || 'まだ、まっさらなノート',
      kind: 'note', run: () => openNote(note.path) }));
    const title = value && !value.startsWith('#') ? value : '';
    let path: string | undefined;
    try { if (title) path = pagePath(title); } catch { /* 作成できない名前でも検索結果を残す。 */ }
    if (!title || (path && !notes().some(note => note.path === path))) result.push({
      id: 'new', label: title ? `「${title}」をつくる` : '新しいノート', detail: title ? 'Enter で書きはじめる' : '名前を入力して、Enter', kind: 'action', run: async () => {
        if (!title) { await newPage(); return; }
        await flush(); const path = await storage.createNote(title); await storage.saveNote(path, `# ${title}\n\n`); await openNote(path);
      }
    });
    if (paperConnected()) {
      if (/^\/.+\.paper$/i.test(value)) result.unshift({ id: 'paper-path', label: `Paper「${value}」を開く`, detail: 'Dropbox の同じ文書を編集', kind: 'action', run: () => openPaper(value) });
      for (const file of paperMatches()) result.unshift({ id: `paper-${file.id}`, label: file.path_display ?? file.name, detail: 'この Paper を開く', kind: 'action', run: () => openPaper(file.id, pendingPaperFile) });
    }
    if (!home() && !isPaperPath(activePath())) {
      const isPublic = notes().find(note => note.path === activePath())?.publication?.visibility === 'public';
      result.push({ id: 'publication', label: isPublic ? 'この記事を非公開にする' : 'この記事を公開する', detail: isPublic ? `${publishStatus()} · 取り下げ後も Git 履歴は残ります` : '本文・タグ・参照画像を公開リポジトリへ送る', kind: 'action', run: () => changePublication(activePath(), isPublic ? 'private' : 'public') });
    }
    if (publisher) result.push({ id: 'publish-sync', label: '公開先を同期する', detail: publishStatus(), kind: 'action', run: async () => { await flush(); await syncPublished(true); } });
    if (native) result.push({ id: 'paper-open', label: 'Paper ファイルを開く', detail: '⌘ O · 元の名前を維持して Dropbox と連携', kind: 'action', run: () => paperFileInput.click() });
    if (isPaperPath(activePath())) result.push({ id: 'paper-recover', label: 'Paper を読み直す', detail: 'ローカルにバックアップを残して Dropbox の内容を読み直す', kind: 'action', run: recoverPaper });
    if (!home() || homeTag()) result.push({ id: 'home', label: 'すべての記事', detail: '更新の新しい順に並べる', kind: 'action', run: () => goHome() });
    result.push({ id: 'settings', label: '設定', detail: '保存する場所と外観、記事の公開', kind: 'action', run: showSettings });
    return result;
  });
  const visibleActions = createMemo(() => mobile ? actions().slice(0, paletteLimit()) : actions());
  createEffect(() => { query(); setSelected(0); setPaletteLimit(pageSize); });
  createEffect(() => {
    // キーボードで未表示の項目へ移動したときも aria-activedescendant の指す要素を用意する。
    if (mobile && selected() >= paletteLimit()) setPaletteLimit(selected() + pageSize);
  });
  createEffect(() => {
    if (palette()) {
      if (!dialog.open) dialog.showModal();
      if (screen() === 'notes') queueMicrotask(() => searchInput?.focus());
    } else if (dialog.open) dialog.close();
  });
  createEffect(() => { selected(); queueMicrotask(() => dialog.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })); });
  async function run(action: PaletteAction | undefined) {
    if (!action || busy()) return;
    setBusy(true);
    try { await action.run(); } catch (error) { report(String(error)); }
    finally { setBusy(false); }
  }
  async function changeLocation(folder?: Folder, plan?: FolderCopyPlan) {
    if (busy() || !settings()) return;
    await savePreferences(switchLocation(settings()!, folder), true, plan);
  }
  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    const next = draft();
    if (!next || busy()) return;
    const changing = next.folder !== settings()?.folder || next.imagesFolder !== settings()?.imagesFolder;
    try { await savePreferences(next, changing); }
    catch (error) { setSettingsError(error instanceof Error ? error.message : String(error)); }
  }
  async function savePreferences(next: Settings, changing: boolean, plan?: FolderCopyPlan) {
    setBusy(true); setSettingsError(''); clearTimeout(clickTimer);
    publishingPaused = true; clearTimeout(publishTimer);
    try {
      if (next.githubRepository) validatePublishingTarget(next.githubRepository, next.githubBranch || 'main');
      await diskRefresh; await navigationTask.catch(() => undefined); await flush();
      await publisher?.wait().catch(() => undefined);
      if (changing) {
        const previous = settings()!;
        if (plan) await executeFolderCopy(plan);
        if (!previous.external && !next.external) await relocateImages(previous, next);
        const manager = await makeStorage(next, true);
        if (!native) await manager.migrateNoteNames();
        const notebook = await createPaperNotebook(manager);
        const initial = await manager.listNotes(false);
        next = await persistSettings(next, previous);
        if (next.external) rememberFolder(next.external);
        clearOutline?.(); clearOutline = undefined; editor?.destroy(); editor = undefined; dirty = false;
        setViewerImage(undefined); setDeleted(null); setSwipedRow(null); clearTimeout(timer);
        ++notesReload; setSettings(next); bindStorage(manager); paperNotebook = notebook; setNotes(initial);
        setActivePath(''); setHome(true); setHomeTag(''); setHomeQuery(''); setHomeLimit(pageSize);
        setVisibilityFilter('all'); history.reset(); document.title = 'pure'; homeScroller.scrollTop = 0;
        if (manager instanceof FolderStorage) scheduleRescan(manager);
      } else {
        if (tokenDraft().trim() !== githubToken()) {
          await saveGithubToken(tokenDraft().trim()); setGithubToken(tokenDraft().trim());
        }
        next = await persistSettings(next, settings()!); setSettings(next);
      }
      closePalette(); connectPublisher();
      workspace?.post('settings', locationKey(next));
      report(changing ? next.external ? 'フォルダを開きました。' : '端末内の保存先を開きました。' : '設定を保存しました。');
    } finally { publishingPaused = false; setBusy(false); }
  }
  async function refreshFolder(retry: boolean) {
    if (!(storage instanceof FolderStorage)) return;
    const manager = storage;
    await diskRefresh; await flush();
    if (storage !== manager) return;
    await manager.refresh(true);
    if (retry) await manager.retry();
    await reloadNotes(false); await reloadActiveArticle('manual');
    updateMetadata(manager, true); scheduleRescan(manager);
  }
  async function recoverFolderItem(id: string) {
    if (!(storage instanceof FolderStorage)) return;
    const manager = storage;
    await flush();
    const path = await manager.recover(id);
    if (manager === storage) { await reloadNotes(false); await openNote(path); }
  }
  function updateDraft(key: keyof Settings, value: string | boolean) { setDraft(previous => previous ? { ...previous, [key]: value } : null); }
  let diskRefresh: Promise<void> | undefined;
  const [checkingFolder, setCheckingFolder] = createSignal(false);
  let rescans: ReturnType<typeof setTimeout>[] = [];
  let indexing: FolderStorage | undefined, checkAgain = false;
  function updateMetadata(manager: FolderStorage, verify = false) {
    if (disposed || manager !== storage) return;
    if (indexing === manager) { checkAgain ||= verify; return; }
    indexing = manager; checkAgain = false;
    const paths = verify && home() ? visibleNotes().map(note => note.path) : [];
    void manager.refreshMetadata(6, paths).then(changed => {
      if (changed && !disposed && storage === manager) return reloadNotes(false);
    }).catch(error => { if (storage === manager) report(String(error)); })
      .finally(() => {
        if (indexing !== manager) return;
        indexing = undefined;
        if (checkAgain) updateMetadata(manager, true);
      });
  }
  // A Files provider often returns its previous snapshot immediately after
  // wake-up, then delivers the remote entries in subsequent enumerations.
  function scheduleRescan(manager: FolderStorage, verifyLater = false) {
    rescans.forEach(clearTimeout);
    rescans = [2500, 10000].map(ms => setTimeout(() => {
      if (manager === storage && document.visibilityState === 'visible') {
        void refreshFromDisk(verifyLater && ms === 10000 ? 'recheck' : 'scan');
      }
    }, ms));
  }
  function refreshCloud(starting = false) {
    if (!(storage instanceof FolderStorage)) return;
    scheduleRescan(storage, starting);
    void refreshFromDisk(starting ? 'recheck' : 'scan');
  }
  const priority = { scan: 0, recheck: 1, all: 2, manual: 3 };
  type Refresh = keyof typeof priority;
  let queued: Refresh | undefined;
  function refreshFromDisk(mode: Refresh = 'all') {
    if (disposed || !ready() || busy()) return;
    // Foreground, focus and refresh events can arrive while the provider is
    // still returning the snapshot from before suspension. Keep one trailing pass.
    if (!queued || priority[mode] > priority[queued]) queued = mode;
    if (diskRefresh) return diskRefresh;
    const manager = storage;
    if (manager instanceof FolderStorage) setCheckingFolder(true);
    diskRefresh = (async () => {
      while (queued && !disposed && storage === manager) {
        const request: Refresh = queued;
        queued = undefined;
        try {
          if (request === 'all' || request === 'manual') await flush();
          if (disposed || storage !== manager) break;
          if (request === 'manual' && !home()) {
            // The active article can still be available while the rest of the
            // folder is offline. Don't block this command on a full listing.
            manager.refreshImages();
            if (isPaperPath(activePath())) await paperNotebook?.refresh();
            await reloadActiveArticle('manual');
            continue;
          }
          const verify = request !== 'scan';
          let changed: boolean;
          try {
            changed = await manager.refresh(verify && (manager instanceof FolderStorage || request === 'manual'));
          } catch (error) {
            // Files can still supply an individual article while directory
            // enumeration is unavailable. Keep the current list intact.
            if (manager === storage && !disposed && manager instanceof FolderStorage && !manager.status.reconnect && !home()) {
              manager.refreshImages(verify ? undefined : new Set());
              if (!isPaperPath(activePath())) await reloadActiveArticle();
            }
            throw error;
          }
          if (disposed || storage !== manager) break;
          if (changed || verify) await reloadNotes(false);
          if (manager instanceof FolderStorage) updateMetadata(manager, verify);
          if (request === 'all' && publisher && !publishingPaused && !(manager instanceof FolderStorage)) await syncPublished().catch(() => undefined);
          if (!home() && !isPaperPath(activePath())) await reloadActiveArticle();
          if ((request === 'all' || request === 'manual') && paperConnected()) {
            await paperNotebook?.refresh();
            if (isPaperPath(activePath())) await reloadActiveArticle();
          }
        } catch (error) {
          if (storage !== manager || disposed) break;
          if (request === 'manual' || request === 'all' || manager instanceof FolderStorage && manager.status.reconnect) report(String(error));
        }
      }
    })().finally(() => { diskRefresh = undefined; setCheckingFolder(false); });
    return diskRefresh;
  }
  function reloadScreen() {
    if (storage instanceof FolderStorage && home()) scheduleRescan(storage, true);
    void refreshFromDisk('manual');
  }
  function scrollOutline(event: WheelEvent) {
    if (!editor || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const aside = event.currentTarget as HTMLElement;
    const panel = aside.querySelector<HTMLElement>('.outline-panel');
    if (!panel || !outlineScrollsArticle(panel.contains(event.target as Node), panel.clientHeight, panel.scrollHeight)) return;
    event.preventDefault();
    const scroller = editor.view.scrollDOM;
    scroller.scrollTop += wheelDistance(event.deltaY, event.deltaMode, editor.view.defaultLineHeight, scroller.clientHeight);
  }

  onMount(() => {
    let unlistenClose: (() => void) | undefined;
    let unlistenScale: (() => void) | undefined;
    let unlistenResume: (() => void) | undefined;
    let unlistenTrackpad: (() => void) | undefined;
    let nativeTrackpadReady = false;
    let sharedTimer: ReturnType<typeof setTimeout> | undefined;
    let sharedTask = Promise.resolve();
    let sharedSettingsChanged = false;
    workspace = workspaceChannel(change => {
      if (!ready() || disposed) return;
      if (change.kind === 'settings') sharedSettingsChanged = true;
      clearTimeout(sharedTimer);
      sharedTimer = setTimeout(() => {
        sharedTask = sharedTask.catch(() => undefined).then(async () => {
          if (disposed || busy()) return;
          if (sharedSettingsChanged) {
            sharedSettingsChanged = false; await flush();
            if (change.folder === locationKey(settings())) sessionStorage.setItem('pure-restore-visit', JSON.stringify(currentVisit()));
            else window.history.replaceState(null, '', '/');
            location.reload(); return;
          }
          if (change.folder !== locationKey(settings())) return;
          await storage.reloadSharedState(); await reloadNotes(); await reloadActiveArticle();
          if (!publishingPaused && !(storage instanceof FolderStorage)) { clearTimeout(publishTimer); publishTimer = setTimeout(() => void syncPublished().catch(() => undefined), 1500); }
        }).catch(error => report(String(error)));
      }, 40);
    });
    const boot = async () => {
      try {
        const currentSettings = props.startup?.settings ?? await loadSettings();
        setSettings(currentSettings);
        const manager = props.startup?.manager ?? await makeStorage(currentSettings);
        bindStorage(manager);
        if (native) {
          const client = createPaperClient();
          try { await client.initialize(); setPaperClient(client); setPaperConnected(client.connected); setPaperStatus(client.connected ? '接続済み' : '未接続'); }
          catch (error) { report(String(error)); setPaperClient(client); }
        }
        paperNotebook = await createPaperNotebook(manager);
        if (!native) await manager.migrateNoteNames();
        if (!currentSettings.external) await restoreRenamedDrafts(manager);
        await reloadNotes(false);
        if (!currentSettings.external) await welcomeIfEmpty(manager);
        try { setGithubToken(await loadGithubToken()); connectPublisher(); } catch (error) { setPublishStatus(String(error)); }
        setReady(true);
        if (manager instanceof FolderStorage) {
          rememberFolder(manager.folder);
          if (props.startup?.manager) { scheduleRescan(manager); updateMetadata(manager); }
          else refreshCloud(true);
        } else if (publisher) void syncPublished().catch(() => undefined);
        if (paperConnected()) void paperNotebook?.refresh().then(() => reloadActiveArticle()).catch(error => report(String(error)));
        const restore = sessionStorage.getItem('pure-restore-visit');
        sessionStorage.removeItem('pure-restore-visit');
        if (restore) {
          const visit = JSON.parse(restore) as Visit;
          const path = visit.path ? manager.resolvePath(safeRelativePath(visit.path)) : '';
          if (visit.kind === 'note' && notes().some(note => note.path === path)) await openNote(path, visit);
          else await goHome(visit.tag ?? '', visit.kind === 'home' ? visit : undefined);
        } else if (props.initialArticle) {
          const requested = new URLSearchParams(location.search).get('workspace');
          if (requested && requested !== locationKey(currentSettings)) { setHome(true); document.title = 'pure'; return; }
          if (!navigator.locks || typeof BroadcastChannel === 'undefined') throw new Error('複数ウィンドウの編集に必要な機能を利用できません。macOS を更新してください。');
          const path = safeRelativePath(props.initialArticle);
          if (!/\.md$/i.test(path) && !isPaperPath(path)) throw new Error('記事のパスが不正です。');
          await openNote(manager.resolvePath(path));
        } else document.title = 'pure';
        if (native && ios) {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          const unlisten = await getCurrentWindow().listen('tauri://resumed', online);
          if (disposed) unlisten(); else unlistenResume = unlisten;
        }
        if (native && !mobile) {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          const win = getCurrentWindow();
          doubleClickDelay = await invoke<number>('double_click_interval');
          unlistenTrackpad = await win.listen<Parameters<typeof swipe.feed>[0] & { x: number; yFromBottom: number }>('pure://trackpad-scroll', event => {
            handleSwipe(event.payload, document.elementFromPoint(event.payload.x, window.innerHeight - event.payload.yFromBottom));
          });
          nativeTrackpadReady = true;
          unlistenScale = await win.onScaleChanged(() => {
            void invoke('refresh_display').then(() => { editor?.view.requestMeasure(); window.dispatchEvent(new Event('resize')); }).catch(error => report(String(error)));
          });
          let closing = false;
          unlistenClose = await win.onCloseRequested(async event => {
            event.preventDefault();
            if (closing) return;
            closing = true;
            try { await flush(); await win.destroy(); }
            catch (error) { closing = false; report(`保存できませんでした。${String(error)}`); }
          });
        }
      } catch (error) { setStartupError(error instanceof Error ? error.message : String(error)); }
    };
    void boot();
    let lastEscape = 0;
    const keydown = (event: KeyboardEvent) => {
      if (!mobile && event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'r') {
        event.preventDefault(); event.stopPropagation();
        if (ready() && !event.repeat && !event.isComposing && !busy() && !viewerImage()) reloadScreen();
        return;
      }
      if (busy()) return;
      if (viewerImage()) { lastEscape = 0; return; }
      if (event.isComposing) return;
      if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        if (palette() || home() || event.repeat) { lastEscape = 0; return; }
        const now = performance.now();
        if (lastEscape && now - lastEscape < 400) {
          lastEscape = 0; event.preventDefault(); event.stopPropagation();
          void goHome().catch(error => report(String(error)));
        } else lastEscape = now;
        return;
      }
      lastEscape = 0;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key) && ready()) {
        event.preventDefault(); event.stopPropagation(); void travel(event.key === 'ArrowLeft' ? -1 : 1); return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && ['Backspace', 'Delete'].includes(event.key) && ready()) {
        event.preventDefault(); event.stopPropagation(); void deleteCurrent(); return;
      }
      if ((event.metaKey || event.ctrlKey) && ['l', 'k', 'p', 'n', 'o', ','].includes(event.key.toLowerCase()) && ready()) {
        event.preventDefault();
        if (event.key.toLowerCase() === 'o') { if (native) paperFileInput.click(); else report('Paper の連携は Mac・iPhone アプリから利用できます。'); }
        else if (event.key === ',') { openPalette(); showSettings(); }
        else if (event.key.toLowerCase() === 'n') void newPage().catch(error => report(String(error)));
        else palette() ? closePalette() : openPalette();
      }
    };
    const online = () => {
      if (storage instanceof FolderStorage) scheduleRescan(storage, true);
      void refreshFromDisk();
    };
    const pageShown = (event: PageTransitionEvent) => { if (event.persisted) online(); };
    const visibility = () => { if (document.visibilityState === 'visible') online(); else void flush().catch(error => report(String(error))); };
    const pagehide = () => { void flush().catch(() => undefined); };
    const swipe = new HistorySwipe();
    let hintTimer: ReturnType<typeof setTimeout> | undefined;
    const handleSwipe = (event: Parameters<typeof swipe.feed>[0], target: Element | null) => {
      if (mobile || !ready() || busy() || palette() || viewerImage()) { swipe.reset(); setSwipeHint(null); return false; }
      if (target?.closest('select, .cm-tooltip, iframe')) { swipe.reset(); return false; }
      for (let node = target; node && node !== paper; node = node.parentElement) {
        if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) { swipe.reset(); return false; }
      }
      const result = swipe.feed(event, performance.now());
      if (result.side) {
        const available = history.canMove(result.side, visit => visit.kind === 'home' || notes().some(note => note.path === visit.path));
        setSwipeHint({ side: result.side, progress: result.progress, available, committed: !!result.direction });
        clearTimeout(hintTimer); hintTimer = setTimeout(() => setSwipeHint(null), 220);
      }
      if (result.direction) void travel(result.direction);
      return result.claim;
    };
    const wheel = (event: WheelEvent) => {
      if (nativeTrackpadReady) return;
      if (handleSwipe(event, event.target instanceof Element ? event.target : null) && event.cancelable) event.preventDefault();
    };
    type Contact = { id: number; gesture: TouchSwipe; mode: 'history' | 'row'; direction: -1 | 1; path: string; initial: number; width: number };
    let contact: Contact | null = null;
    let suppressClickUntil = 0;
    const cancelTouch = () => { contact = null; setSwipeHint(null); setSwipedRow(null); };
    const touchstart = (event: TouchEvent) => {
      if (!mobile) return;
      clearTimeout(hintTimer); setSwipeHint(null); suppressClickUntil = 0;
      if (event.touches.length !== 1 || !ready() || busy() || palette() || viewerImage()) { cancelTouch(); return; }
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest('input, textarea, select, iframe, .cm-tooltip, .palette-trigger, .notice, .note-delete')) { contact = null; return; }
      if (window.getSelection()?.toString() || !home() && editor && !editor.view.state.selection.main.empty) { cancelTouch(); return; }
      const touch = event.touches[0]; const width = paper.clientWidth;
      const edge = touch.clientX <= 24 ? -1 : touch.clientX >= width - 24 ? 1 : null;
      if (edge) {
        setSwipedRow(null);
        contact = { id: touch.identifier, gesture: new TouchSwipe({ x: touch.clientX, y: touch.clientY, time: performance.now() }), mode: 'history', direction: edge, path: '', initial: 0, width };
        return;
      }
      const card = home() ? target.closest<HTMLElement>('.note-card[data-note-path]') : null;
      const path = card?.dataset.notePath;
      if (card && path && !isPaperPath(path)) {
        const initial = swipedRow()?.path === path ? swipedRow()!.offset : 0;
        if (swipedRow()?.path !== path) setSwipedRow(null);
        contact = { id: touch.identifier, gesture: new TouchSwipe({ x: touch.clientX, y: touch.clientY, time: performance.now() }), mode: 'row', direction: -1, path, initial, width: card.clientWidth };
      } else { contact = null; setSwipedRow(null); }
    };
    const touchmove = (event: TouchEvent) => {
      if (!contact) return;
      if (event.touches.length !== 1 || event.touches[0].identifier !== contact.id || palette() || busy()) { cancelTouch(); return; }
      const touch = event.touches[0]; const result = contact.gesture.move({ x: touch.clientX, y: touch.clientY, time: performance.now() });
      if (result.cancelled) { cancelTouch(); return; }
      if (!result.claimed) return;
      if (contact.mode === 'history' && (result.dx > 0 ? -1 : 1) !== contact.direction) { cancelTouch(); return; }
      event.preventDefault(); event.stopPropagation(); suppressClickUntil = performance.now() + 450;
      if (contact.mode === 'history') {
        const hint = touchHistoryProgress(result.dx, contact.width);
        setSwipeHint({ side: contact.direction, progress: hint.progress, available: history.canMove(contact.direction, visit => visit.kind === 'home' || notes().some(note => note.path === visit.path)), committed: false });
      } else {
        const row = rowSwipeOffset(result.dx, contact.initial, contact.width);
        setSwipedRow({ path: contact.path, offset: row.offset, dragging: true, full: row.full });
      }
    };
    const touchend = (event: TouchEvent) => {
      if (!contact) return;
      const touch = [...event.changedTouches].find(touch => touch.identifier === contact!.id);
      if (!touch) { cancelTouch(); return; }
      const current = contact; contact = null;
      const result = current.gesture.move({ x: touch.clientX, y: touch.clientY, time: performance.now() });
      if (!result.claimed) { setSwipeHint(null); return; }
      event.preventDefault(); event.stopPropagation(); suppressClickUntil = performance.now() + 450;
      if (current.mode === 'history') {
        const hint = touchHistoryProgress(result.dx, current.width);
        if (hint.complete && (result.dx > 0 ? -1 : 1) === current.direction) void travel(current.direction);
        clearTimeout(hintTimer); hintTimer = setTimeout(() => setSwipeHint(null), 180);
      } else {
        const row = rowSwipeOffset(result.dx, current.initial, current.width);
        if (row.full) { setSwipedRow({ path: current.path, offset: -current.width, dragging: false, full: true }); void deleteArticle(current.path); }
        else setSwipedRow(row.open ? { path: current.path, offset: -rowActionWidth, dragging: false, full: false } : null);
      }
    };
    const click = (event: MouseEvent) => {
      if (!mobile || event.detail === 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (performance.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); return; }
      if (swipedRow() && target?.closest('.note-card')?.getAttribute('data-note-path') === swipedRow()!.path && !target.closest('.note-delete')) {
        setSwipedRow(null); event.preventDefault(); event.stopImmediatePropagation();
      }
    };
    paper.addEventListener('touchstart', touchstart, { capture: true, passive: true });
    paper.addEventListener('touchmove', touchmove, { capture: true, passive: false });
    paper.addEventListener('touchend', touchend, { capture: true, passive: false });
    paper.addEventListener('touchcancel', cancelTouch, true); paper.addEventListener('click', click, true);
    paper.addEventListener('wheel', wheel, { capture: true, passive: false });
    const paperDrop = (event: DragEvent) => {
      const file = [...(event.dataTransfer?.files ?? [])].find(file => /\.paper$/i.test(file.name));
      if (!file) return;
      event.preventDefault(); event.stopPropagation();
      void importPaperFile(file).catch(error => report(String(error)));
    };
    const paperDrag = (event: DragEvent) => { if ([...(event.dataTransfer?.types ?? [])].includes('Files') && home()) event.preventDefault(); };
    paper.addEventListener('drop', paperDrop, true); paper.addEventListener('dragover', paperDrag);
    window.addEventListener('keydown', keydown, true);
    if (!mobile) {
      onCleanup(titlePreview(paper, () => storage, path =>
        path === activePath() ? editor?.view.state.doc.toString() : undefined));
    }
    const removeHomeScrollbar = scrollIndicator(homeScroller, homeScroller.parentElement!);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pageshow', pageShown);
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('online', online);
    window.addEventListener('focus', online);
    let lastFullRefresh = performance.now();
    const retry = setInterval(() => {
      if (!ready() || busy() || document.visibilityState !== 'visible') return;
      // iOS can coalesce ticks after sleeping. Use elapsed time, not tick count.
      const now = performance.now();
      if (now - lastFullRefresh >= 59_000) {
        lastFullRefresh = now;
        void refreshFromDisk();
      } else if (storage instanceof FolderStorage) void refreshFromDisk('scan');
    }, 30_000);
    onCleanup(() => {
      rescans.forEach(clearTimeout);
      articleChecks.forEach(clearTimeout);
      disposed = true; clearTimeout(hintTimer); clearTimeout(clickTimer); clearTimeout(timer); clearTimeout(toastTimer); clearInterval(retry);
      clearTimeout(sharedTimer); workspace?.close();
      paper.removeEventListener('touchstart', touchstart, true); paper.removeEventListener('touchmove', touchmove, true); paper.removeEventListener('touchend', touchend, true); paper.removeEventListener('touchcancel', cancelTouch, true); paper.removeEventListener('click', click, true);
      paper.removeEventListener('wheel', wheel, true); paper.removeEventListener('drop', paperDrop, true); paper.removeEventListener('dragover', paperDrag);
      window.removeEventListener('keydown', keydown, true); document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pageshow', pageShown);
      window.removeEventListener('pagehide', pagehide); window.removeEventListener('online', online); window.removeEventListener('focus', online);
      clearTimeout(publishTimer); removeHomeScrollbar(); unlistenStorage?.(); unlistenClose?.(); unlistenScale?.(); unlistenTrackpad?.(); unlistenResume?.(); clearOutline?.(); editor?.destroy();
    });
  });

  return <main ref={paper} class="paper" aria-label="pure">
    <input type="file" accept=".paper" hidden ref={paperFileInput} aria-label="Paper ファイルを選択" onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importPaperFile(file).catch(error => report(String(error))); }} />
    <Show when={native && !mobile}><div class="native-title-region" data-tauri-drag-region /></Show>
    <section class="home-surface" hidden={!home()} aria-label="記事一覧">
      <div class="home-scroll" ref={homeScroller} onScroll={event => {
        if (mobile && homeLimit() < homeNotes().length && nearEnd(event.currentTarget)) setHomeLimit(n => n + pageSize);
      }}>
        <header class="home-heading"><h1><Show when={!homeTag()} fallback={homeTag()}><AnimatedWordmark active={home() && !palette()} /></Show></h1>
          <Show when={settings()?.external}>
            <button type="button" class="folder-refresh" disabled={busy()} aria-busy={checkingFolder()} aria-label="フォルダを再読み込み" title="フォルダを再読み込み" onClick={reloadScreen}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6.4M20 5.5V11h-5.5" /></svg>
              <span aria-live="polite">{checkingFolder() ? '確認中' : folderStatus()?.detail ? folderStatus()?.label : '更新'}</span>
            </button>
          </Show>
        </header>
        <div class="home-search"><input type="search" aria-label="記事を探す" placeholder="タイトル、タグで探す" value={homeQuery()} onInput={event => { setHomeLimit(pageSize); setHomeQuery(event.currentTarget.value); }} /><Show when={homeQuery()}><button type="button" onClick={() => setHomeQuery('')}>すべて</button></Show></div>
        <div class="publication-filters" role="group" aria-label="記事の公開範囲"><For each={[{ value: 'all' as const, label: 'すべて' }, { value: 'private' as const, label: '非公開' }, { value: 'public' as const, label: '公開' }]}>{filter => <button type="button" aria-pressed={visibilityFilter() === filter.value} onClick={() => { setHomeLimit(pageSize); setVisibilityFilter(filter.value); }}>{filter.label}</button>}</For></div>
        <div class="note-grid"><For each={visibleNotes()}>{note => <article class="note-card" data-note-path={note.path} classList={{ 'is-swiping': rowSwipe(note.path)?.dragging, 'is-revealed': (rowSwipe(note.path)?.offset ?? 0) < 0, 'is-delete-ready': rowSwipe(note.path)?.full }} style={{ '--row-offset': `${rowSwipe(note.path)?.offset ?? 0}px` }}>
          <Show when={mobile && !isPaperPath(note.path)}><button class="note-delete" type="button" aria-label={`${note.title}を削除`} tabindex={isSwiped(note.path) ? 0 : -1} disabled={busy()} onClick={() => void deleteArticle(note.path)}>削除</button></Show>
          <div class="note-card-content">
            <button class="note-title" data-preview-path={note.path} type="button" disabled={!ready() || busy()} onClick={event => activateNote(event, note.path)} onDblClick={() => { if (!mobile) { clearTimeout(clickTimer); void openArticleWindow(note.path); } }}><Typeset text={note.title} /></button>
            <div class="note-tags">
              <Show when={isConflictCopy(note.path)}><span title={note.path}>競合コピー</span></Show>
              <Show when={note.publication?.visibility === 'public'}><PublicationIcon label="公開" status={publishStatus()} /></Show>
              <Show when={note.publication?.visibility === 'private' && publishStatus() !== '公開先は最新です'}><PublicationIcon pending label="取り下げ設定あり" status={publishStatus()} /></Show>
              <For each={note.tags.slice(0, 3)}>{tag => <button type="button" onClick={() => void followReference({ kind: 'tag', value: tag, from: 0, to: 0 })}>{tag}</button>}</For>
              <Show when={note.tags.length > 3}><span class="tags-more" title={note.tags.slice(3).join('、')}>…</span></Show>
            </div>
          </div>
        </article>}</For></div>
        <Show when={ready() && homeNotes().length === 0}><p class="home-empty">{homeQuery() ? '見つかりませんでした。' : 'まだ、何も書かれていません。'}</p></Show>
      </div>
    </section>
    <div class="writing-surface" hidden={home()} ref={host} aria-busy={!ready()} onClick={event => {
      const image = event.target.closest('.cm-embed-image button')?.querySelector('img');
      if (image?.naturalWidth) setViewerImage(image);
    }} />
    <Show when={!home() && viewerImage()} keyed>{image =>
      <ImageViewer image={image} onDismiss={() => setViewerImage(undefined)} />
    }</Show>
    <Show when={ready() && !home() && !mobile && outline().length > 0}>
      <aside class="article-outline" onWheel={scrollOutline} style={{ '--toc-trigger-width': `${outlineGutter()}px` }}>
        <button class="outline-trigger" type="button" aria-label="目次を表示" onClick={event => event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('nav button')?.focus()} />
        <nav class="outline-panel" aria-label="記事の目次"><For each={outline()}>{heading => <button type="button" class="outline-heading" classList={{ 'is-current': heading.from === outlineCurrent() }} aria-current={heading.from === outlineCurrent() ? 'location' : undefined} style={{ '--toc-depth': String(heading.level - outlineLevel()) }} onClick={() => jumpToHeading(heading)}><Typeset text={heading.title} /></button>}</For></nav>
      </aside>
    </Show>
    <div class="history-swipe" classList={{ 'is-visible': !!swipeHint(), 'is-forward': swipeHint()?.side === 1, 'is-unavailable': !swipeHint()?.available }} style={{ '--swipe-progress': String(swipeHint()?.progress ?? 0) }} aria-hidden="true"><span>{swipeHint()?.side === 1 ? '›' : '‹'}</span></div>
    <Show when={startupError()}><div class="startup-message" role="alert"><p>ノートを開けませんでした。</p><p>{startupError()}</p><button type="button" onClick={() => location.reload()}>もう一度開く</button></div></Show>
    <Show when={ready()}><button class="palette-trigger" classList={{ 'is-native-desktop': native && !mobile }} type="button" aria-label="ノートを開く" title="記事の操作とノート（⌘ L）" onClick={() => openPalette()}><span aria-hidden="true">···</span></button></Show>
    <dialog class="palette" ref={dialog} aria-label={screen() === 'notes' ? 'ノートとコマンド' : '設定'} onCancel={event => { event.preventDefault(); if (!busy()) closePalette(); }} onClick={event => { if (event.target === dialog && !busy()) closePalette(); }}>
      <div class="palette-inner">
        <Show when={screen() === 'notes'} fallback={<form class="settings" onSubmit={saveSettings}>
          <div class="palette-heading"><button type="button" disabled={busy()} onClick={() => { setScreen('notes'); setSettingsError(''); }}>← ノートへ</button><div class="palette-top-actions"><button class="quiet-button" type="button" disabled={busy()} aria-label="閉じる" onClick={closePalette}>閉じる</button><Show when={mobile && (!home() || homeTag())}><button class="palette-home" type="button" disabled={busy()} aria-label="トップページに戻る" onClick={() => void goHome().catch(error => report(String(error)))}>top</button></Show></div></div>
          <fieldset disabled={busy()}><legend>外観</legend>
            <div class="theme-options" role="radiogroup" aria-label="外観"><For each={[{ value: 'light', label: 'ライト' }, { value: 'dark', label: 'ダーク' }, { value: 'auto', label: '自動' }]}>{option => <label><input type="radio" name="theme" value={option.value} checked={(draft()?.theme ?? 'auto') === option.value} onChange={() => updateDraft('theme', option.value)} />{option.label}</label>}</For></div>
          </fieldset>
          <FolderSettings current={settings()!} draft={draft()!} manager={storage} status={folderStatus()} busy={busy()}
            update={updateDraft} flush={flush} open={changeLocation} refresh={refreshFolder} recover={recoverFolderItem} />
          <fieldset disabled={busy() || !native}><legend>GitHub に公開</legend>
            <p class="setting-description">すべての記事は初期状態で非公開です。記事の ⋯ または ⌘ L から公開を選ぶと、本文・タグ・参照画像を指定した GitHub リポジトリに公開します。取り下げ後も Git の過去履歴は残ります。</p>
            <div class="connection-fields github-fields"><label>記事専用リポジトリ<input placeholder="your-account/your-notes" value={draft()?.githubRepository ?? ''} onInput={event => updateDraft('githubRepository', event.currentTarget.value.trim())} spellcheck={false} autocapitalize="off" /></label>
            <label>ブランチ<input placeholder="main" value={draft()?.githubBranch ?? 'main'} onInput={event => updateDraft('githubBranch', event.currentTarget.value.trim())} spellcheck={false} autocapitalize="off" /></label>
            <label>GitHub トークン<input type="password" value={tokenDraft()} onInput={event => setTokenDraft(event.currentTarget.value)} autocomplete="off" spellcheck={false} autocapitalize="off" placeholder="Fine-grained personal access token" /></label></div>
            <p class="setting-description">{publishStatus()}。トークンはこの端末のキーチェーンだけに保存します。Paper 文書は公開の対象になりません。</p>
          </fieldset>
          <Show when={native}><PaperSettings client={paperClient()} connected={paperConnected()} status={paperStatus()} onConnected={paperConnectionChanged} /></Show>
          <p class="settings-error" role="alert">{settingsError()}</p>
          <div class="settings-footer"><span>pure <span class="version">{version}</span></span><button type="submit" class="save-button" disabled={busy()}>{busy() ? '保存しています' : '設定を保存'}</button></div>
        </form>}>
          <div class="palette-search"><input ref={searchInput} type="text" role="combobox" aria-label="ノートを検索、または新しくつくる" aria-autocomplete="list" aria-controls="note-options" aria-expanded="true" aria-activedescendant={`option-${selected()}`} placeholder="ノートを探す、つくる。" value={query()} onInput={event => setQuery(event.currentTarget.value)} onKeyDown={event => {
            if (event.isComposing) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); const length = actions().length; setSelected(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + length) % length); }
            if (event.key === 'Enter') { event.preventDefault(); void run(actions()[selected()]); }
          }} /><div class="palette-top-actions"><Show when={mobile}><button class="palette-settings" type="button" disabled={busy()} aria-label="設定を開く" onClick={showSettings}>設定</button></Show><button class="escape-key" type="button" aria-label="閉じる" onClick={closePalette}>{mobile ? '閉じる' : 'esc'}</button><Show when={mobile && (!home() || homeTag())}><button class="palette-home" type="button" disabled={busy()} aria-label="トップページに戻る" onClick={() => void goHome().catch(error => report(String(error)))}>top</button></Show></div></div>
          <Show when={!home() && !isPaperPath(activePath())}>
            <section class="article-actions" aria-label="この記事の操作">
              <div class="article-visibility"><span>公開範囲</span><div class="visibility-control"><span class="visibility-value">{articleIsPublic() ? '公開' : '非公開'}</span><button class="publication-switch" type="button" role="switch" aria-label="この記事を公開" aria-checked={articleIsPublic()} disabled={busy()} onClick={() => void toggleArticlePublication()}><span /></button></div></div>
              <p class="article-publish-status">{currentArticle()?.publication ? publishStatus() : '公開すると、本文と参照画像が GitHub リポジトリに公開されます。'}</p>
              <Show when={articleWarning()}><p class="settings-error" role="status">{articleWarning()}</p></Show>
              <div class="article-menu-buttons">
                <Show when={mobile && settings()?.external}><button type="button" class="article-reload" disabled={busy()} onClick={() => { closePalette(); reloadScreen(); }}>この記事を再読み込み</button></Show>
                <button class="article-delete" type="button" disabled={busy()} onClick={() => { setArticleMenuError(''); void deleteArticle(activePath()); }}>この記事を削除</button></div>
              <Show when={articleMenuError()}><p class="settings-error" role="alert">{articleMenuError()}</p></Show>
            </section>
          </Show>
          <div class="palette-results" id="note-options" role="listbox" aria-label="ノートとコマンド" aria-busy={busy()} onScroll={event => {
            if (mobile && paletteLimit() < actions().length && nearEnd(event.currentTarget)) setPaletteLimit(n => n + pageSize);
          }}>
            <Show when={filtered().length === 0 && query()}><p class="empty-result">まだ、ここには何もありません。</p></Show>
            <For each={visibleActions()}>{(action, index) => <button type="button" role="option" id={`option-${index()}`} aria-selected={isSelected(index())} aria-posinset={index() + 1} aria-setsize={actions().length} class="palette-option" classList={{ 'is-action': action.kind === 'action', 'is-current': action.id === activePath() }} disabled={busy()} onPointerMove={event => { if (event.pointerType !== 'touch') setSelected(index()); }} onClick={() => void run(action)}>
              <span class="option-name" data-preview-path={action.kind === 'note' ? action.id : undefined}><Typeset text={action.label} /></span><span class="option-detail">{action.detail}</span><span class="option-enter" aria-hidden="true">↵</span>
            </button>}</For>
          </div>
          <div class="palette-footer"><span>pure</span><span>↑ ↓ 選ぶ <span class="footer-space">↵ 開く</span></span></div>
        </Show>
      </div>
    </dialog>
    <Show when={message()}><div class="notice" role="status"><span>{message()}</span><Show when={deleted()}><button type="button" onClick={() => void restoreDeleted()}>元に戻す</button></Show><button class="notice-close" type="button" aria-label="通知を閉じる" onClick={() => setMessage('')}>×</button></div></Show>
  </main>;
}
