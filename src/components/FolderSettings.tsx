import { createSignal, For, Show, onMount } from 'solid-js';
import { canPickFolder, exportFile, folderKey, FolderBackend, folderStateStore, pickFolder, type Folder } from '../lib/folder-backend';
import { FolderStorage, type FolderStatus } from '../lib/folder-storage';
import { auditLocalFolder, planFolderCopy, type FolderCopyPlan } from '../lib/folder-copy';
import { chooseFolder, ios, legacyPhoneFiles, mobile, native, type Settings, type StorageManager } from '../lib/storage';
import { toMarkdown } from '../lib/transformer';

type Audit = Pick<FolderCopyPlan, 'missing' | 'warnings'>;
function Findings(props: { result: Audit }) {
  return <div class="folder-findings">
    <p>不足・未解決の参照 {props.result.missing.length} 件</p>
    <For each={props.result.missing}>{item => <p>{item}</p>}</For>
    <For each={props.result.warnings}>{item => <p>{item}</p>}</For>
  </div>;
}

interface Props {
  current: Settings;
  draft: Settings;
  manager: StorageManager;
  status?: FolderStatus;
  busy: boolean;
  update(key: 'folder' | 'imagesFolder', value: string): void;
  flush(): Promise<void>;
  open(folder?: Folder, plan?: FolderCopyPlan): Promise<void>;
  refresh(retry: boolean): Promise<void>;
  recover(id: string): Promise<void>;
}

const historyKey = 'pure-folder-history';
function previousFolders(): Folder[] {
  try {
    const rows = JSON.parse(localStorage.getItem(historyKey) ?? '[]');
    return rows.filter((f: Folder) => typeof f.id === 'string' && typeof f.name === 'string');
  } catch { return []; }
}
export function rememberFolder(folder: Folder) {
  const others = previousFolders().filter(item => folderKey(item) !== folderKey(folder));
  try { localStorage.setItem(historyKey, JSON.stringify([folder, ...others])); } catch { /* The folder itself remains in settings. */ }
}

export default function FolderSettings(props: Props) {
  const folderOnly = native && ios;
  const [external, setExternal] = createSignal(folderOnly || !!props.current.external);
  const [picked, setPicked] = createSignal<Folder>();
  const [copy, setCopy] = createSignal<FolderCopyPlan>();
  const [audit, setAudit] = createSignal<Audit>();
  const [error, setError] = createSignal('');
  const [working, setWorking] = createSignal(false);
  const [older, setOlder] = createSignal<FolderStorage[]>([]);
  const [legacy, setLegacy] = createSignal<Awaited<ReturnType<typeof legacyPhoneFiles>>>([]);
  const [showLegacy, setShowLegacy] = createSignal(false);
  const [preview, setPreview] = createSignal<{ id: string; text: string }>();
  const [drafts, setDrafts] = createSignal<{ name: string; text: string; source: string }[]>([]);
  onMount(async () => {
    if (!native) return;
    const keys = Object.keys(localStorage).filter(k => k.startsWith('pure-recovery:'));
    setDrafts(keys.flatMap(key => {
      const parts = /^pure-recovery:(.+):([^:]+\.md)(?::[^:]+)?$/i.exec(key);
      return parts ? [{ source: parts[1], name: parts[2], text: localStorage.getItem(key) ?? '' }] : [];
    }));
    if (folderOnly) {
      try { setLegacy(await legacyPhoneFiles(props.current)); }
      catch { setError('旧版のファイルを確認できませんでした。'); }
    }
    for (const folder of previousFolders()) {
      if (props.current.external && folderKey(folder) === folderKey(props.current.external)) continue;
      try {
        const history = new FolderStorage(folder, new FolderBackend(folder.id, folder.identity), await folderStateStore(folder));
        await history.reloadSharedState();
        if (history.status.records.length) setOlder(list => [...list, history]);
      } catch { setError('以前の保存先の記録を取得できませんでした。'); }
    }
  });
  const run = async (task: () => Promise<unknown>) => {
    if (working() || props.busy) return;
    setError(''); setWorking(true);
    try { await task(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setWorking(false); }
  };
  const localPath = (kind: 'notes' | 'images') => run(async () => {
    const path = await chooseFolder(kind);
    if (path) { props.update(kind === 'notes' ? 'folder' : 'imagesFolder', path); setAudit(undefined); }
  });
  const select = () => run(async () => {
    const folder = await pickFolder();
    if (!folder) return;
    await new FolderBackend(folder.id, folder.identity).list();
    setCopy(undefined); setPicked(folder);
  });
  const inspect = (target?: Folder) => run(async () => {
    await props.flush();
    if (target) setCopy(await planFolderCopy(props.manager.backend, props.current, new FolderBackend(target.id, target.identity), target.id));
    else setAudit(await auditLocalFolder(props.manager.backend, props.current));
  });
  const records = (manager: FolderStorage, status: FolderStatus, active: boolean) => <For each={status.records}>{entry =>
    <details class="folder-record" onToggle={async event => {
      if (!event.currentTarget.open || !/\.md$/i.test(entry.path)) return;
      try { setPreview({ id: entry.id, text: new TextDecoder().decode(await manager.recoveryBytes(entry.id)) }); }
      catch { setError('退避した記事を読み取れませんでした。'); }
    }}>
      <summary>{entry.kind === 'conflict' ? '競合' : entry.kind === 'deleted' ? '削除済み' : '未反映'}　{entry.path}</summary>
      <p>{new Date(entry.time).toLocaleString('ja-JP')}</p>
      <Show when={preview()?.id === entry.id}><pre>{preview()?.text}</pre></Show>
      <div class="folder-buttons">
        <button type="button" onClick={() => run(async () => exportFile(entry.path, await manager.recoveryBytes(entry.id)))}>書き出す</button>
        <Show when={active && entry.path.toLowerCase().endsWith('.md')}>
          <button type="button" onClick={() => run(() => props.recover(entry.id))}>別名で復元</button>
        </Show>
      </div>
    </details>
  }</For>;
  return <fieldset class="folder-settings" disabled={props.busy || working()}>
    <legend>保存先</legend>
    <Show when={canPickFolder && !folderOnly}>
      <div class="theme-options" role="radiogroup" aria-label="保存先">
        <label><input type="radio" name="location" checked={!external()} onChange={() => setExternal(false)} />端末内</label>
        <label><input type="radio" name="location" checked={external()} onChange={() => setExternal(true)} />外部フォルダ</label>
      </div>
    </Show>
    <Show when={!external()} fallback={<>
      <p class="setting-description">同じフォルダを各端末で開きます。記事は Markdown、画像は assets/ に保存します。クラウドへの転送は選択したサービスが行います。</p>
      <Show when={ios}><p class="setting-description">Dropbox または iCloud Drive を使います。表示されない場合は「ファイル」→「ブラウズ」→「…」→「編集」で保存先を有効にしてください。</p></Show>
      <Show when={props.current.external}>{folder => <>
        <p class="folder-path">使用中　{folder().name}</p>
        <Show when={props.status}>{status => <>
          <p role="status">{status().label}　未反映 {status().pending} 件・競合 {status().conflicts} 件</p>
          <Show when={status().detail}><p class="setting-description">{status().detail}</p></Show>
          <div class="folder-buttons">
            <button type="button" onClick={() => run(() => props.refresh(false))}>再読み込み</button>
            <Show when={status().pending}><button type="button" onClick={() => run(() => props.refresh(true))}>未反映を再試行</button></Show>
          </div>
          {records(props.manager as FolderStorage, status(), true)}
        </>}</Show>
      </>}</Show>
      <div class="folder-buttons">
        <button type="button" onClick={select}>{props.current.external || picked() ? 'フォルダを変更' : 'フォルダを選ぶ'}</button>
        <Show when={!folderOnly && props.current.external}><button type="button" onClick={() => run(() => props.open())}>解除して端末内に戻す</button></Show>
      </div>
      <Show when={picked()}>{target => <>
        <p class="folder-path">選択先　{ios ? target().name : target().id}</p>
        <p class="setting-description">開くだけでは記事を移しません。空のフォルダは空の一覧で開きます。</p>
        <div class="folder-buttons">
          <button type="button" onClick={() => run(() => props.open(target()))}>このフォルダを開く</button>
          <Show when={!mobile && !props.current.external}>
            <button type="button" onClick={() => inspect(target())}>現在の記事と画像をコピーして開く</button>
          </Show>
        </div>
        <Show when={copy()}>{plan => <section class="copy-plan">
          <p>記事 {plan().notes} 件・画像 {plan().images} 件</p>
          <p>同じ内容 {plan().skipped} 件はスキップ。同名で内容が違う {plan().conflicts.length} 件は上書きしません。</p>
          <For each={plan().conflicts}>{path => <p>{path}</p>}</For>
          <Findings result={plan()} />
          <Show when={plan().missing.length + plan().conflicts.length} fallback={
            <button type="button" class="save-button" onClick={() => run(() => props.open(target(), plan()))}>コピーを実行して開く</button>
          }><p>不足や衝突を解消してから、もう一度確認してください。</p></Show>
        </section>}</Show>
      </>}</Show>
    </>}>
      <p>Markdown の保存先</p>
      <p class="folder-path">{native ? props.draft.folder : 'このブラウザの保存領域'}</p>
      <Show when={props.current.external} fallback={<>
        <Show when={native && !mobile}><button class="text-button" type="button" onClick={() => localPath('notes')}>Markdown のフォルダを選ぶ ↗</button></Show>
        <p>画像の保存先</p>
        <p class="folder-path">{native ? props.draft.imagesFolder || props.draft.folder + '/assets' : 'このブラウザの保存領域'}</p>
        <Show when={native && !mobile}><button class="text-button" type="button" onClick={() => localPath('images')}>画像のフォルダを選ぶ ↗</button>
          <p class="setting-description">画像の保存先を変えると既存画像をコピーし、記事内の参照を更新します。</p>
        </Show>
        <Show when={native}>
          <div class="folder-buttons"><button type="button" onClick={() => inspect()}>端末内の記事と画像を確認</button></div>
          <Show when={audit()}>{result => <Findings result={result()} />}</Show>
        </Show>
      </>}>
        <p class="setting-description">共有フォルダのファイルは残ります。</p>
        <button type="button" class="text-button" onClick={() => run(() => props.open())}>解除して端末内に戻す</button>
      </Show>
    </Show>
    <Show when={legacy().length}>
      <details class="folder-record" onToggle={event => setShowLegacy(event.currentTarget.open)}>
        <summary>旧版のファイルを書き出す</summary>
        <p>元のファイルは残ります。画像は assets フォルダに入れ、表示されたフォルダ構成を保ってください。</p>
        <Show when={showLegacy()}><For each={legacy()}>{file =>
          <div class="folder-buttons"><button type="button" onClick={() => run(async () => {
            const bytes = await file.read();
            if (!bytes) throw new Error('ファイルが見つかりません。');
            await exportFile(file.path, bytes);
          })}>{file.path} を書き出す</button></div>
        }</For></Show>
      </details>
    </Show>
    <For each={older()}>{manager => <details class="folder-record">
      <summary>以前の保存先　{manager.folder.name}（{manager.status.records.length} 件）</summary>
      {records(manager, manager.status, false)}
      <button type="button" class="text-button" onClick={() => run(() => props.open(manager.folder))}>元のフォルダを開く</button>
    </details>}</For>
    <For each={drafts()}>{item => <details class="folder-record">
      <summary>端末の下書き　{item.name}</summary><p class="folder-path">{item.source}</p>
      <pre>{item.text}</pre>
      <button type="button" class="text-button" onClick={() => run(() => exportFile(item.name, new TextEncoder().encode(toMarkdown(item.text))))}>書き出す</button>
    </details>}</For>
    <Show when={working()}><p role="status">保存先を確認しています…</p></Show>
    <Show when={error()}><p class="settings-error" role="alert">{error()}</p></Show>
  </fieldset>;
}
