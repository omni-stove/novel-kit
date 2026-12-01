import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { findProjectRoot, formatTraits, normalizeOutputs, outputPath } from '../../src/build.mjs';
import {
  CONFIG_FILENAME,
  DEFAULT_VIEW,
  findConfigFile,
  readSettingsFile,
  readWorkConfig,
  writeParts,
  writeSettingsFile,
} from '../../src/config.mjs';
import {
  BUILTIN_ENGLISH_PRESETS,
  BUILTIN_PRESETS,
  computeMetrics,
  enPdfPageSize,
  layoutsEqual,
  matchesPdfScriptPage,
  normalizeLayout,
} from '../../src/layout.mjs';
import { countTextChars, readLines, splitLines, splitRawLines, stripInlineMarkup } from '../../src/lib/text-parser.mjs';
import { createTokenizer } from '../../src/lib/tokenizer.mjs';
import { parsePageSpec } from '../../src/pdf.mjs';
import { backupMessage, backupPlan } from './backup.mjs';
import { joinEdit, retitleEdit } from './chapters.mjs';
import {
  buildDocument,
  buildOutline,
  computeStats,
  describeLayout,
  detectLanguageOfLines,
  listWorkFiles,
} from './document.mjs';
import { setBundle } from './l10n.mjs';
import { emphasisMarkup, kanjiRunAt, rubyMarkup } from './markup.mjs';
import { analyzeProse, proseReport } from './prose.mjs';
import { moveFiles, remapParts, renumberPlan } from './reorder.mjs';
import { createSettingsEditorProvider, createWorkSettingsController, SETTINGS_VIEW_TYPE } from './settings-editor.mjs';
import { renderWebviewHtml } from './webview.mjs';

const RENDER_DELAY_MS = 250;
/** 同じ段落への入力がこの間隔以内に続けば、取り消しの1回分にまとめる */
const UNDO_GROUP_MS = 1500;
/** 小説プレビュー（カスタムエディタ）のID。workbench.editorAssociations で .txt の既定にできる */
// package.json の customEditors と同じIDでなければならない
const EDITOR_VIEW_TYPE = 'novelPreview.editor';
/** 小説パネルの開け閉め・タブ・幅を覚えておく globalState のキー。次に開くプレビューもこの状態で始める */
const PANEL_STATE_KEY = 'novelPreview.panel';
const PANEL_TABS = ['prose', 'work', 'page'];

let context;
let statusBar;
let cliOutput = null;
/** 開いているプレビュー（.txt のタブとして開いたものと、横に出したもの） */
const sessions = new Set();
/** テキストエディタの横に出す、アクティブなエディタに追従するプレビュー（1つだけ） */
let sidePreview = null;
/** 「プレビューに切り替える」で開くタブに渡す、テキストエディタで見ていた位置（{ filePath, line }） */
let pendingReveal = null;

// .txt の言語IDは入っている拡張によって変わる（plaintext とは限らない）ので、拡張子だけで判定する
const isManuscript = (doc) => !!doc && doc.uri.scheme === 'file' && doc.uri.fsPath.endsWith('.txt');

const config = () => vscode.workspace.getConfiguration('novelPreview');

/** 利用者のプリセット（設定 novelPreview.presets）。english が true なら "english": true のものだけ、false ならそれ以外 */
function userPresets(english = false) {
  const raw = config().get('presets');
  const all = raw && typeof raw === 'object' ? raw : {};
  return Object.fromEntries(Object.entries(all).filter(([, layout]) => !!layout?.english === english));
}

/** 組み込みと利用者のプリセットを合わせ、正規化したもの（同じ名前は利用者のものが勝つ） */
function allPresets(english = false) {
  const merged = { ...(english ? BUILTIN_ENGLISH_PRESETS : BUILTIN_PRESETS), ...userPresets(english) };
  return Object.fromEntries(
    Object.entries(merged).map(([name, layout]) => [name, normalizeLayout(layout, { english })]),
  );
}

/** 原稿から一番近い設定ファイル（novel.json）のパス。ワークスペースの外までは探さない。無ければ null */
function layoutFileFor(doc) {
  const dir = dirname(doc.uri.fsPath);
  const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? dir;
  return findConfigFile(dir, root);
}

let warnedLayoutFile = null;

/**
 * 原稿に効いている設定 { layout, english, view, sceneBreak, sceneBreakIndent, parts, names }（日本語・英語のレイアウトと表示設定、場面区切りの記号と字下げ、部の境界、作中の名前）。
 * 設定ファイルが無い・読めないときは既定のプリセットと既定の表示設定（読めないときは1度だけ警告を出す）
 */
function settingsFor(doc) {
  const file = layoutFileFor(doc);
  if (file) {
    try {
      const settings = readSettingsFile(file);
      if (warnedLayoutFile === file) warnedLayoutFile = null;
      return settings;
    } catch (err) {
      if (warnedLayoutFile !== file) {
        warnedLayoutFile = file;
        vscode.window.showWarningMessage(
          vscode.l10n.t(
            'Cannot read {0}, so the default settings are used: {1}',
            vscode.workspace.asRelativePath(file),
            err.message,
          ),
        );
      }
    }
  }
  return {
    layout: allPresets()[config().get('defaultPreset')] ?? normalizeLayout(null),
    english: normalizeLayout(null, { english: true }),
    view: { ...DEFAULT_VIEW },
    sceneBreak: { ja: null, en: null },
    sceneBreakIndent: null,
    parts: null,
    names: [],
  };
}

/** 原稿の文字がアルファベット中心なら英語の組版 */
const isEnglishManuscript = (doc) => detectLanguageOfLines(splitLines(doc.getText())) === 'en';

/**
 * 原稿に効く設定。原稿の言語に応じて日本語か英語のレイアウトを返す。
 * 返す値: { layout, view, english: 英語の原稿か, sceneBreak: 場面区切りの記号（null なら既定）,
 *   sceneBreakIndent: 区切りの字下げ（null なら中央。英語の原稿は常に null）, parts: 部の境界（null なら分けない）,
 *   names: 作中の名前（文章の傾向で繰り返しとして数えない） }
 */
function resolvedSettingsFor(doc) {
  const { layout, english, view, sceneBreak, sceneBreakIndent, parts, names } = settingsFor(doc);
  const en = isEnglishManuscript(doc);
  return {
    layout: en ? english : layout,
    view,
    english: en,
    sceneBreak: en ? sceneBreak.en : sceneBreak.ja,
    sceneBreakIndent: en ? null : sceneBreakIndent,
    parts,
    names,
  };
}

const layoutFor = (doc) => resolvedSettingsFor(doc).layout;

function metricsFor(doc) {
  const { layout, english } = resolvedSettingsFor(doc);
  return computeMetrics(layout, { english });
}

/**
 * 一番近い設定ファイルへ書き、すべてのプレビューを組み直す。まだ無ければ原稿と同じディレクトリに作る（壊れていれば書かずにエラーを出す）。
 * patch: { layout } で原稿の言語のレイアウト（日本語か英語）を差し替え、{ view } で表示設定の一部を上書きする
 */
function updateSettings(doc, patch) {
  const current = settingsFor(doc);
  const file = layoutFileFor(doc) ?? join(dirname(doc.uri.fsPath), CONFIG_FILENAME);
  if (file === warnedLayoutFile) {
    vscode.window.showErrorMessage(
      vscode.l10n.t(
        'Cannot save the settings because {0} is broken. Fix or delete the file.',
        vscode.workspace.asRelativePath(file),
      ),
    );
    return;
  }
  const english = isEnglishManuscript(doc);
  try {
    writeSettingsFile(file, {
      layout: !english && patch.layout ? patch.layout : current.layout,
      english: english && patch.layout ? patch.layout : current.english,
      view: { ...current.view, ...patch.view },
    });
  } catch (err) {
    vscode.window.showErrorMessage(vscode.l10n.t('Could not save the settings: {0}', err.message));
  }
  refreshLayout();
}

const setLayout = (doc, layout) => updateSettings(doc, { layout });

function refreshLayout() {
  for (const session of sessions) session.render();
  updateStatusBar();
}

/** ファイルの行列。エディタで開いていれば未保存の内容を返す */
function linesOf(filePath) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === filePath);
  return open ? splitLines(open.getText()) : readLines(filePath);
}

/** ファイルの行列（見出しの `# 題` を読み替える前）。プレビューの編集で原稿の行をそのまま書き戻す元テキスト */
function rawLinesOf(filePath) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === filePath);
  return splitRawLines(open ? open.getText() : readFileSync(filePath, 'utf-8'));
}

/** いま操作しているプレビュー（タブが前面のもの。無ければ横のプレビュー） */
const activeSession = () => [...sessions].find((s) => s.panel.active) ?? sidePreview;

/** コマンドやステータスバーが対象にする原稿（アクティブなテキストエディタの原稿、無ければいま操作しているプレビューの原稿） */
function activeManuscript() {
  const editorDoc = vscode.window.activeTextEditor?.document;
  if (isManuscript(editorDoc)) return editorDoc;
  return activeSession()?.doc ?? null;
}

/**
 * プレビュー1枚（webview）と、それが表示している原稿のセッションを作り、sessions に加えて返す。
 * doc: 表示する原稿。null なら「原稿を開いてください」の案内を出す
 * follow: アクティブなテキストエディタに追従して doc を差し替える（横のプレビュー）
 * initialLine: 最初の描画で表示する doc の行（開いたファイルの先頭か、テキストエディタから切り替えたときの見ていた位置）
 * session.applying はプレビュー自身の編集を反映している最中か（その変更通知は「外からの変更」に数えない）、
 * session.externalChange は取り消し・テキストエディタ・外部ツールなど、プレビュー以外が原稿を変えたか、
 * session.scope は表示範囲（描画のたびに設定ファイルの値で更新する。既定は作品全体）。
 * 取り消し履歴の要素は { filePath, startLine, before: 行の配列, after: 行の配列, time }
 */
function createSession(panel, { doc = null, follow = false, initialLine = null } = {}) {
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
  let renderTimer;
  /** @type {Promise<unknown>} */
  let editQueue = Promise.resolve();

  const session = {
    panel,
    doc,
    follow,
    files: [],
    applying: false,
    externalChange: false,
    scope: DEFAULT_VIEW.scope,
    // プレビューでの編集の取り消し・やり直し。カスタムエディタの Cmd+Z は開いたファイルにしか効かず、
    // 作品全体の表示で別のファイルを編集したときに無関係な変更を取り消してしまうので、自前で持つ
    undoStack: [],
    redoStack: [],
    // プレビューの外でファイルが変わったら、そのファイルの履歴は行位置が当てにならないので捨てる
    dropHistory(filePath) {
      session.undoStack = session.undoStack.filter((e) => e.filePath !== filePath);
      session.redoStack = session.redoStack.filter((e) => e.filePath !== filePath);
    },
    render,
    scheduleRender() {
      clearTimeout(renderTimer);
      renderTimer = setTimeout(render, RENDER_DELAY_MS);
    },
    postReveal() {
      panel.webview.postMessage({ type: 'reveal', target: revealTarget() });
    },
  };
  session.novelPanel = createNovelPanel(session);

  /** テキストエディタ側のカーソル位置 { fileIndex, line }（このプレビューが表示しているファイルにあるときだけ。無ければ null） */
  function revealTarget() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return null;
    const fileIndex = session.files.indexOf(editor.document.uri.fsPath);
    return fileIndex < 0 ? null : { fileIndex, line: editor.selection.active.line };
  }

  /** 最初の描画の1回だけ、開いたファイルの表示位置を返す（2回目以降は null） */
  function takeInitialReveal() {
    if (initialLine == null) return null;
    const target = { fileIndex: session.files.indexOf(session.doc.uri.fsPath), line: initialLine };
    initialLine = null;
    return target.fileIndex < 0 ? null : target;
  }

  /** 原稿を組んで webview に送る。focusEdit: 描画後にプレビュー側で編集を始める位置（{ fileIndex, line, offset }） */
  function render({ focusEdit = null } = {}) {
    clearTimeout(renderTimer);
    if (!session.doc) {
      panel.webview.postMessage({
        type: 'message',
        text: vscode.l10n.t('Open a manuscript text file (.txt) to show the preview.'),
      });
      return;
    }

    const filePath = session.doc.uri.fsPath;
    const { layout, view, english, sceneBreak, sceneBreakIndent, parts } = resolvedSettingsFor(session.doc);
    session.scope = view.scope;
    const metrics = computeMetrics(layout, { english });
    // スクロール表示はウェブ小説の読み味を見るためのもので、縦書きのレイアウトでも横書きに組む
    const flowMetrics =
      view.mode === 'scroll' && metrics.vertical
        ? computeMetrics({ ...layout, writingMode: 'horizontal' }, { english })
        : metrics;
    try {
      const built = buildDocument({
        filePath,
        scope: session.scope,
        metrics: flowMetrics,
        linesOf,
        rawLinesOf,
        sceneBreak,
        sceneBreakIndent,
        parts,
        chapterBreak: view.chapterBreak,
        blankAfterHeading: view.blankAfterHeading,
      });
      session.files = built.files;
      const presets = allPresets(english);
      const initialReveal = takeInitialReveal();
      const layoutFile = layoutFileFor(session.doc);
      if (follow)
        panel.title = vscode.l10n.t(
          'Preview: {0}',
          built.files.length > 1 ? basename(dirname(filePath)) : basename(filePath),
        );
      panel.webview.postMessage({
        type: 'render',
        css: built.css,
        body: built.body,
        metrics,
        language: metrics.language,
        layout: metrics.layout,
        presets,
        presetName: Object.keys(presets).find((name) => layoutsEqual(presets[name], layout, { english })) ?? null,
        layoutFile: layoutFile ? vscode.workspace.asRelativePath(layoutFile) : null,
        outputs: menuOutputs(layoutFile),
        userPresetNames: Object.keys(userPresets(english)),
        scope: session.scope,
        view,
        canShowWork: listWorkFiles(filePath).includes(filePath),
        showBackup: config().get('show.backup'),
        reveal: initialReveal ?? revealTarget(),
        forceReveal: !!initialReveal,
        sources: built.sources,
        focusEdit,
        external: session.externalChange,
      });
      session.externalChange = false;
    } catch (err) {
      panel.webview.postMessage({
        type: 'message',
        text: vscode.l10n.t('Could not make the preview: {0}', err.message),
      });
    }
  }

  /**
   * プレビューでの編集を原稿に反映し、取り消し履歴に積む。
   * edit: 1行を text で置き換える（text に改行があれば行が増える）。merge: 行頭での Backspace。前の行の末尾へつなげる
   */
  async function applyPreviewEdit(msg) {
    const filePath = session.files[msg.fileIndex];
    if (!filePath) return;
    const target = await vscode.workspace.openTextDocument(filePath);
    if (msg.line < 0 || msg.line >= target.lineCount) return;

    const edit = new vscode.WorkspaceEdit();
    let focusEdit = msg.focus ?? null;
    let change;
    if (msg.type === 'merge') {
      if (msg.line === 0) return;
      const prev = target.lineAt(msg.line - 1);
      const cur = target.lineAt(msg.line).text;
      edit.delete(target.uri, new vscode.Range(prev.range.end, new vscode.Position(msg.line, 0)));
      focusEdit = { fileIndex: msg.fileIndex, line: msg.line - 1, offset: prev.text.length };
      change = { startLine: msg.line - 1, before: [prev.text, cur], after: [prev.text + cur] };
    } else {
      const before = target.lineAt(msg.line).text;
      if (before === msg.text) return;
      edit.replace(target.uri, target.lineAt(msg.line).range, msg.text);
      change = { startLine: msg.line, before: [before], after: msg.text.split(/\r?\n/) };
    }
    if (!(await applyTracked(edit))) return;
    recordHistory({ filePath, ...change });

    // 行数が変わると行番号がずれるので、すぐ組み直して編集位置を渡す
    // （1行の中の変更はプレビュー側が自分で表示を保つので、通常の遅延描画に任せる）
    if (msg.type === 'merge' || msg.text.includes('\n')) render({ focusEdit });
  }

  async function applyTracked(edit) {
    session.applying = true;
    try {
      return await vscode.workspace.applyEdit(edit);
    } finally {
      session.applying = false;
    }
  }

  /** 取り消し履歴に積む（やり直し履歴は捨てる）。1つの段落の中で打ち続けている間は1回分にまとめる（行数が変わる編集はまとめない） */
  function recordHistory(entry) {
    session.redoStack = [];
    const now = Date.now();
    const last = session.undoStack.at(-1);
    const typing = (e) => e.before.length === 1 && e.after.length === 1;
    if (
      last &&
      typing(last) &&
      typing(entry) &&
      last.filePath === entry.filePath &&
      last.startLine === entry.startLine &&
      now - last.time < UNDO_GROUP_MS
    ) {
      last.after = entry.after;
      last.time = now;
      return;
    }
    session.undoStack.push({ ...entry, time: now });
  }

  /**
   * redo: false で取り消し、true でやり直し。プレビューの外で変わっていれば、そのファイルの履歴を捨てて警告する。
   * 反映後は変わった段落の末尾で編集を続ける（別のファイルなら、そこまで表示を動かす）
   */
  async function undoPreviewEdit(redo) {
    const from = redo ? session.redoStack : session.undoStack;
    const to = redo ? session.undoStack : session.redoStack;
    const entry = from.pop();
    if (!entry) return;
    const [current, restored] = redo ? [entry.before, entry.after] : [entry.after, entry.before];

    const target = await vscode.workspace.openTextDocument(entry.filePath);
    const endLine = entry.startLine + current.length - 1;
    const intact =
      endLine < target.lineCount && current.every((text, i) => target.lineAt(entry.startLine + i).text === text);
    if (!intact) {
      session.dropHistory(entry.filePath);
      vscode.window.showWarningMessage(
        redo
          ? vscode.l10n.t('Cannot redo because {0} was changed outside the preview.', basename(entry.filePath))
          : vscode.l10n.t('Cannot undo because {0} was changed outside the preview.', basename(entry.filePath)),
      );
      return;
    }

    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      target.uri,
      new vscode.Range(entry.startLine, 0, endLine, target.lineAt(endLine).text.length),
      restored.join('\n'),
    );
    if (!(await applyTracked(edit))) return;
    // まとめた入力の途中から打ち直しても、この取り消しとは別の1回にする
    entry.time = 0;
    to.push(entry);

    const fileIndex = session.files.indexOf(entry.filePath);
    const line = entry.startLine + restored.length - 1;
    render({ focusEdit: fileIndex < 0 ? null : { fileIndex, line, offset: restored.at(-1).length } });
  }

  /** このプレビューが表示しているファイルのうち、未保存のものを保存する */
  async function saveFiles() {
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && session.files.includes(d.uri.fsPath));
    await Promise.all(dirty.map((d) => d.save()));
  }

  /**
   * webview からのメッセージ。panel は小説パネルのメッセージ（msg.msg）、view は表示範囲・倍率・編集のオンオフ・表示の形（ページ・スクロール）を設定ファイルに書き、同じ設定を見ているプレビューすべてに反映する。
   * jump は見ている位置のファイル（作品全体の表示なら、開いたファイルとは限らない）をテキストエディタで開く
   */
  function onMessage(msg) {
    switch (msg.type) {
      case 'ready':
        return render();
      case 'view':
        return session.doc && updateSettings(session.doc, { view: msg.view });
      case 'jump':
        return openInTextEditor(session.files[msg.fileIndex], msg.line, panel);
      case 'backup':
        return backup();
      case 'openText':
        return replaceWithTextEditor(session, session.files[msg.fileIndex] ?? session.doc?.uri.fsPath, msg.line ?? 0);
      case 'refresh':
        return render({ focusEdit: msg.focusEdit ?? null });
      case 'edit':
      case 'merge':
        // 入力のたびに届くので、適用順が前後しないよう直列にする
        editQueue = editQueue
          .then(() => applyPreviewEdit(msg))
          .catch((err) =>
            vscode.window.showErrorMessage(vscode.l10n.t('Could not apply the edit in the preview: {0}', err.message)),
          );
        return editQueue;
      case 'undo':
      case 'redo':
        // 直前の入力の反映が終わってから取り消す
        editQueue = editQueue
          .then(() => undoPreviewEdit(msg.type === 'redo'))
          .catch((err) =>
            vscode.window.showErrorMessage(
              msg.type === 'redo'
                ? vscode.l10n.t('Could not redo the edit in the preview: {0}', err.message)
                : vscode.l10n.t('Could not undo the edit in the preview: {0}', err.message),
            ),
          );
        return editQueue;
      case 'save':
        return saveFiles();
      case 'export':
        if (!msg.names) return exportPdf(session);
        return (
          session.doc && buildOutputs(vscode.Uri.file(layoutFileFor(session.doc) ?? session.doc.uri.fsPath), msg.names)
        );
      case 'panel':
        return session.novelPanel.onMessage(msg.msg);
    }
  }

  panel.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
  const uri = (name) => panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, name));
  panel.webview.html = renderWebviewHtml({
    cssUris: [uri('preview.css'), uri('panel.css'), uri('work-settings.css')],
    jsUris: [uri('l10n.js'), uri('settings.js'), uri('panel.js'), uri('preview.js')],
    cspSource: panel.webview.cspSource,
    nonce: randomBytes(16).toString('hex'),
    panel: storedPanelState(),
    language: vscode.env.language,
  });
  panel.webview.onDidReceiveMessage(onMessage);
  panel.onDidChangeViewState(updateStatusBar);
  panel.onDidDispose(() => {
    clearTimeout(renderTimer);
    session.novelPanel.dispose();
    sessions.delete(session);
    if (sidePreview === session) sidePreview = null;
    updateStatusBar();
  });

  sessions.add(session);
  return session;
}

/**
 * .txt を「小説プレビュー」で開いたときのタブ（カスタムエディタ）。文書の保存・取り消しは VS Code が面倒を見る。
 * 作品全体の表示でも、開いたファイルの位置から見せる（テキストエディタから切り替えたときは、そこで見ていた行）
 */
const editorProvider = {
  resolveCustomTextEditor(document, panel) {
    const initialLine = pendingReveal?.filePath === document.uri.fsPath ? pendingReveal.line : 0;
    pendingReveal = null;
    createSession(panel, { doc: document, initialLine });
    updateStatusBar();
  },
};

/** テキストエディタの横にプレビューを出す（すでにあれば、アクティブな原稿に差し替えて前に出す） */
function openSidePreview() {
  const doc = vscode.window.activeTextEditor?.document;
  if (sidePreview) {
    if (isManuscript(doc)) sidePreview.doc = doc;
    sidePreview.panel.reveal(undefined, true);
    sidePreview.render();
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'novelPreview',
    vscode.l10n.t('Preview'),
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { retainContextWhenHidden: true, enableFindWidget: true },
  );
  sidePreview = createSession(panel, { doc: isManuscript(doc) ? doc : null, follow: true });
}

/** プレビューからテキストエディタの該当行へ。プレビューのタブは残し、すでに見えているエディタがあればそこへ、無ければ横に開く */
async function openInTextEditor(filePath, line, fromPanel) {
  if (!filePath) return;
  const visible = vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === filePath);
  const anyEditor = vscode.window.visibleTextEditors.find(
    (e) => isManuscript(e.document) && e.viewColumn !== fromPanel.viewColumn,
  );
  const doc = await vscode.workspace.openTextDocument(filePath);
  const editor = await vscode.window.showTextDocument(doc, {
    viewColumn: visible?.viewColumn ?? anyEditor?.viewColumn ?? vscode.ViewColumn.Beside,
  });
  const pos = new vscode.Position(Math.min(line, doc.lineCount - 1), 0);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

/**
 * 「テキストで開く」。.txt のタブとして開いたプレビューは、同じ場所でテキストエディタに入れ替える。
 * 横に出したプレビューは隣にエディタがある前提なので、入れ替えずにそちらの該当行へ飛ぶ
 */
async function replaceWithTextEditor(session, filePath, line) {
  if (!filePath) return;
  if (session.follow) return openInTextEditor(filePath, line, session.panel);

  let editor;
  if (filePath === session.doc?.uri.fsPath) {
    // 同じグループでプレビューとして開いているファイルは、showTextDocument しても既存のプレビューのタブが前に出るだけで
    // テキストエディタにならない。「エディターを再度開く」でタブをその場で置き換える
    session.panel.reveal();
    await vscode.commands.executeCommand('reopenActiveEditorWith', 'default');
    editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.fsPath !== filePath) return;
  } else {
    const doc = await vscode.workspace.openTextDocument(filePath);
    editor = await vscode.window.showTextDocument(doc, { viewColumn: session.panel.viewColumn });
    // 文書はテキストエディタが引き継ぐので、未保存の変更があってもプレビューのタブを閉じて失うものはない
    session.panel.dispose();
  }
  const pos = new vscode.Position(Math.min(line, editor.document.lineCount - 1), 0);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.AtTop);
}

/** 「プレビューに切り替える」。テキストエディタのタブを、同じ場所で小説プレビューに入れ替える（「テキストで開く」の逆） */
async function replaceWithPreview() {
  const editor = vscode.window.activeTextEditor;
  if (!isManuscript(editor?.document)) return;
  const { uri } = editor.document;
  pendingReveal = { filePath: uri.fsPath, line: editor.visibleRanges[0]?.start.line ?? editor.selection.active.line };
  // 「エディターを再度開く」と同じ内部コマンド。タブをその場で置き換えるので、未保存の変更があっても保存確認は出ない
  // （開いてからテキストエディタのタブを閉じる方法だと、閉じるときに確認が出る）
  await vscode.commands.executeCommand('reopenActiveEditorWith', EDITOR_VIEW_TYPE);
  pendingReveal = null;
}

/** プリセットの保存先。ワークスペースを開いていればワークスペース設定、無ければユーザー設定 */
const presetTarget = () =>
  vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;

/** 原稿の今のレイアウトを名前を付けてプリセットに保存する。英語のレイアウトは "english": true を付けて保存し、英語の原稿のときだけ出す */
async function savePreset(doc) {
  const { layout, english } = resolvedSettingsFor(doc);
  const name = await vscode.window.showInputBox({
    title: english
      ? vscode.l10n.t('Save the Layout as a Preset (English)')
      : vscode.l10n.t('Save the Layout as a Preset'),
    prompt: vscode.l10n.t('Preset name'),
    value: describeLayout(layout, { english }),
    validateInput: (v) => (v.trim() ? null : vscode.l10n.t('Enter a name')),
  });
  if (!name) return;
  const saved = english ? { ...layout, english: true } : layout;
  await config().update(
    'presets',
    { ...userPresets(false), ...userPresets(true), [name.trim()]: saved },
    presetTarget(),
  );
}

/** 利用者のプリセットを名前で消す */
async function deletePreset(name) {
  const presets = { ...userPresets(false), ...userPresets(true) };
  if (!(name in presets)) return;
  delete presets[name];
  await config().update('presets', presets, presetTarget());
}

/** レイアウトをプリセットから選ぶクイックピック。選んだものを原稿の設定ファイルに書く */
async function selectLayout() {
  const doc = activeManuscript();
  if (!doc) return;
  const { layout: current, english } = resolvedSettingsFor(doc);
  const presets = allPresets(english);
  const describePreset = (layout) => {
    const paper =
      layout.orientation === 'landscape'
        ? vscode.l10n.t('{0} landscape', layout.paper)
        : vscode.l10n.t('{0} portrait', layout.paper);
    if (english) return vscode.l10n.t('{0} · {1}', paper, `${layout.fontSize}pt`);
    return vscode.l10n.t(
      '{0} · {1}',
      paper,
      layout.writingMode === 'vertical' ? vscode.l10n.t('Vertical') : vscode.l10n.t('Horizontal'),
    );
  };
  const picked = await vscode.window.showQuickPick(
    Object.entries(presets).map(([name, layout]) => ({
      label: name,
      description: describePreset(layout),
      picked: layoutsEqual(layout, current, { english }),
    })),
    {
      title: english
        ? vscode.l10n.t('Layout ({0} · English)', basename(dirname(doc.uri.fsPath)))
        : vscode.l10n.t('Layout ({0})', basename(dirname(doc.uri.fsPath))),
      placeHolder: describeLayout(current, { english }),
    },
  );
  if (picked) setLayout(doc, presets[picked.label]);
}

/**
 * 拡張に同梱した novel CLI（dist/novel-cli.cjs）を VS Code の Node で動かし、ログを出力チャンネルに出しながら進捗を通知する。
 * 成功したら true、失敗したら「ログを見る」付きのエラー（failure）を出して false を返す
 */
function runNovelCli(args, { cwd, title, failure }) {
  cliOutput ??= vscode.window.createOutputChannel(vscode.l10n.t('Novel Outputs'));
  cliOutput.clear();
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title },
    (progress) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [join(context.extensionPath, 'dist', 'novel-cli.cjs'), ...args], {
          cwd,
          // 作ったファイルは拡張が開く（shouldOpen）ので、CLI の --open では開かせない
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AUTO_OPEN: '0' },
        });
        // 初回は Chrome のダウンロードで時間がかかるので、CLI の最後の行を通知に出しておく
        const log = (chunk) => {
          const text = chunk.toString();
          cliOutput.append(text);
          const last = text
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .pop();
          if (last) progress.report({ message: last });
        };
        child.stdout.on('data', log);
        child.stderr.on('data', log);
        // 起動できなかったときは close が来ないことがあるので、error でも終える（両方来ても1回だけ）
        let finished = false;
        const finish = async (ok) => {
          if (finished) return;
          finished = true;
          resolve(ok);
          if (ok) return;
          const picked = await vscode.window.showErrorMessage(failure, vscode.l10n.t('Show Log'));
          if (picked) cliOutput.show(true);
        };
        child.on('error', (err) => {
          cliOutput.appendLine(err.message);
          finish(false);
        });
        child.on('close', (code) => finish(code === 0));
      }),
  );
}

/** 作ったファイルを開くか。CLI の --open と同じく、環境変数 AUTO_OPEN=0 なら開かない */
const shouldOpen = () => config().get('openAfterExport') !== false && process.env.AUTO_OPEN !== '0';

/**
 * PDF出力（novel pdf / novel pdf-en）。session があればその表示範囲（このファイル / 作品全体）で、無ければ開いている原稿1ファイルを出力する。
 * 日本語は novel pdf、英語は novel pdf-en（判型は用紙から選ぶ）。章ごとの改ページと章見出しの後の空行は、プレビューの表示設定と同じにする。
 * 出力先はワークスペース（無ければ原稿のディレクトリ）の out/preview/ で、終わったら開く（shouldOpen）
 */
function exportPdf(session = activeSession()) {
  const doc = session?.doc ?? activeManuscript();
  if (!doc) return;
  const filePath = doc.uri.fsPath;
  const dir = dirname(filePath);
  const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? dir;
  const { layout, english, view, sceneBreak, sceneBreakIndent } = resolvedSettingsFor(doc);
  const metrics = computeMetrics(layout, { english });
  const command = english ? 'pdf-en' : 'pdf';

  const whole = session?.doc === doc && session.scope === 'work' && session.files.length > 1;
  // 英訳は story/en/ に置くので、作品名は en の親から取る
  const workDir = basename(dir) === 'en' ? dirname(dir) : dir;
  const work = basename(workDir) === 'story' ? basename(dirname(workDir)) : basename(workDir);
  const name = whole ? work : `${work}-${basename(filePath, '.txt')}`;

  let out;
  let options;
  if (english) {
    const pageSize = enPdfPageSize(layout);
    if (!pageSize) {
      vscode.window.showWarningMessage(
        vscode.l10n.t(
          'English PDFs are typeset in 6×9in, 5×8in or A5 (portrait). The current paper is none of these, so the PDF is 6×9in.',
        ),
      );
    }
    out = `${name}-en-${pageSize ?? '6x9'}.pdf`;
    options = [`--${pageSize ?? '6x9'}`];
  } else {
    if (!matchesPdfScriptPage(layout)) {
      vscode.window.showWarningMessage(
        vscode.l10n.t(
          'PDFs are typeset in A4 landscape with the default margins. The paper and margin settings apply to the preview only.',
        ),
      );
    }
    const size = `${metrics.chars}x${metrics.lines}`;
    out = `${name}-${metrics.vertical ? size : 'horizontal'}.pdf`;
    options = !metrics.vertical
      ? ['--horizontal']
      : layout.lines == null
        ? ['--chars', String(layout.chars)]
        : ['--size', size];
    if (metrics.vertical && layout.areaAlign === 'center') options.push('--area-center');
  }
  if (sceneBreak) options.push('--scene-break', sceneBreak);
  if (sceneBreakIndent != null) options.push('--scene-break-indent', String(sceneBreakIndent));
  if (!view.chapterBreak) options.push('--no-chapter-break');
  if (view.blankAfterHeading && !english) options.push('--blank-after-heading');
  const outPath = join(root, 'out', 'preview', out);
  mkdirSync(dirname(outPath), { recursive: true });

  runNovelCli([command, ...options, '-o', outPath, whole ? dir : filePath], {
    cwd: root,
    title: vscode.l10n.t('Exporting the PDF ({0})', out),
    failure: vscode.l10n.t('Could not export the PDF.'),
  }).then((ok) => ok && shouldOpen() && vscode.env.openExternal(vscode.Uri.file(outPath)));
}

/**
 * 出力を作る novel.json のパス（選ばなかったときは null）。uri（エクスプローラー・タイトルバーから）か、アクティブな
 * novel.json・原稿から一番近いもの。見つからなければワークスペースの novel.json から選ばせる
 */
async function workConfigFileFor(uri) {
  const editorDoc = vscode.window.activeTextEditor?.document;
  const target =
    uri instanceof vscode.Uri
      ? uri
      : editorDoc && basename(editorDoc.uri.fsPath) === CONFIG_FILENAME
        ? editorDoc.uri
        : activeManuscript()?.uri;
  if (target?.scheme === 'file') {
    if (basename(target.fsPath) === CONFIG_FILENAME) return target.fsPath;
    const dir = statSync(target.fsPath).isDirectory() ? target.fsPath : dirname(target.fsPath);
    const found = findConfigFile(dir, vscode.workspace.getWorkspaceFolder(target)?.uri.fsPath ?? dir);
    if (found) return found;
  }
  const files = await vscode.workspace.findFiles(`**/${CONFIG_FILENAME}`, '**/node_modules/**');
  if (files.length <= 1) {
    if (files.length === 0) vscode.window.showInformationMessage(vscode.l10n.t('{0} not found.', CONFIG_FILENAME));
    return files[0]?.fsPath ?? null;
  }
  const picked = await vscode.window.showQuickPick(
    files
      .map((f) => ({ label: vscode.workspace.asRelativePath(dirname(f.fsPath)), file: f.fsPath }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    { title: vscode.l10n.t('Work to Build') },
  );
  return picked?.file ?? null;
}

/**
 * その場の指定（novel build の --pages / --limit / --target / --ruby-parens）を、選んだ出力に効くものだけ聞く。
 * 空欄なら付けない。取りやめたら null。返す値: { args: CLI に足す引数, pages }
 */
async function askBuildOptions(outputs, work) {
  const keys = new Set(outputs.flatMap((o) => formatTraits(o.format).extra));
  const args = [];
  const ask = async (key, flag, options) => {
    if (!keys.has(key)) return '';
    const value = await vscode.window.showInputBox({ ignoreFocusOut: true, ...options });
    if (value === undefined) return null;
    if (value.trim()) args.push(flag, value.trim());
    return value.trim();
  };

  const pages = await ask('pages', '--pages', {
    title: vscode.l10n.t('Body pages to extract (pdf)'),
    prompt: vscode.l10n.t('Example: {0}', '42,50-53'),
    validateInput: (v) =>
      !v.trim() || parsePageSpec(v) ? null : vscode.l10n.t('Write it as {0}', '42 / 42-45 / 42,50,60-62'),
  });
  if (pages === null) return null;
  const limit = await ask('limit', '--limit', {
    title: vscode.l10n.t('Number of files to typeset from the start (pdf)'),
    validateInput: (v) =>
      !v.trim() || /^[1-9]\d*$/.test(v.trim()) ? null : vscode.l10n.t('Write an integer of 1 or more'),
  });
  if (limit === null) return null;
  const target = await ask('target', '--target', {
    title: vscode.l10n.t('Target readers (split / merge)'),
    placeHolder: work.target ?? undefined,
  });
  if (target === null) return null;

  if (keys.has('rubyParens') && outputs.some((o) => o.format === 'merge' && !o.rubyParens)) {
    const picked = await vscode.window.showQuickPick(
      [
        { label: vscode.l10n.t('Keep as Is'), parens: false },
        { label: vscode.l10n.t('In Parentheses'), description: '漢字（かんじ）', parens: true },
      ],
      { title: vscode.l10n.t('Ruby (merge)'), ignoreFocusOut: true },
    );
    if (!picked) return null;
    if (picked.parens) args.push('--ruby-parens');
  }
  return { args, pages: pages || null };
}

/** 出力の説明（QuickPick・プレビューの「出力」のメニューに出す）。出力名が形式の名前なら出力先だけ */
const describeOutput = (name, output) => (name === output.format ? output.out : `${output.format} → ${output.out}`);

/** プレビューの「出力」のメニューに出す novel.json（file）の出力 [{ name, description }]。無い・読めなければ空 */
function menuOutputs(file) {
  if (!file) return [];
  try {
    const work = readWorkConfig(file);
    const outputs = normalizeOutputs(work.outputs, work.id);
    return Object.entries(outputs).map(([name, output]) => ({ name, description: describeOutput(name, output) }));
  } catch {
    return [];
  }
}

/**
 * novel.json の outputs から選んだ出力を、novel build と同じ処理（同梱の CLI の build）で作る。
 * names: 作る出力名（null なら選ばせる）。
 * 出力先は設定 novelPreview.outDir（ワークスペースのフォルダから。既定は out）。
 * PDF・RTF は終わったら開き（shouldOpen）、それ以外は出力先を知らせる
 */
async function buildOutputs(uri, names = null) {
  const file = await workConfigFileFor(uri);
  if (!file) return;
  const label = vscode.workspace.asRelativePath(file);
  let work;
  let outputs;
  try {
    work = readWorkConfig(file);
    outputs = normalizeOutputs(work.outputs, work.id);
  } catch (err) {
    vscode.window.showErrorMessage(vscode.l10n.t('Cannot read {0}: {1}', label, err.message));
    return;
  }
  const available = Object.keys(outputs);
  if (available.length === 0) {
    vscode.window.showInformationMessage(vscode.l10n.t('{0} has no outputs.', label));
    return;
  }

  const missing = Array.isArray(names) ? names.filter((name) => !available.includes(name)) : [];
  if (missing.length > 0)
    vscode.window.showWarningMessage(vscode.l10n.t('The outputs of {0} have no {1}.', label, missing.join(', ')));
  const picked = Array.isArray(names)
    ? { names: names.filter((name) => available.includes(name)) }
    : await vscode.window.showQuickPick(
        [
          ...available.map((name) => ({
            label: name,
            description: describeOutput(name, outputs[name]),
            names: [name],
          })),
          ...(available.length > 1
            ? [
                { label: '', kind: vscode.QuickPickItemKind.Separator, names: [] },
                { label: vscode.l10n.t('All Outputs'), description: available.join(', '), names: available },
              ]
            : []),
        ],
        { title: vscode.l10n.t('Outputs ({0})', label) },
      );
  if (!picked?.names.length) return;
  const selected = picked.names.map((name) => outputs[name]);
  const options = await askBuildOptions(selected, work);
  if (!options) return;

  const base = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath ?? findProjectRoot(work.dir);
  const outDir = resolve(base, config().get('outDir') || 'out');
  const ok = await runNovelCli(['build', file, ...picked.names, '--out-dir', outDir, ...options.args], {
    cwd: base,
    title: vscode.l10n.t('Building ({0})', picked.names.join(', ')),
    failure: vscode.l10n.t('Could not build {0}.', picked.names.join(', ')),
  });
  if (!ok) return;

  const paths = selected.map((o) => ({
    path: outputPath(o, base, { outDir, pages: options.pages }),
    ...formatTraits(o.format),
  }));
  const opened = shouldOpen() ? paths.filter((p) => p.open) : [];
  for (const { path } of opened) vscode.env.openExternal(vscode.Uri.file(path));
  const rest = paths.filter((p) => !opened.includes(p));
  if (rest.length === 0) return;
  const action = await vscode.window.showInformationMessage(
    vscode.l10n.t('Built: {0}', rest.map((p) => vscode.workspace.asRelativePath(p.path)).join(', ')),
    vscode.l10n.t('Open Folder'),
  );
  if (action) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(rest[0].path));
}

/**
 * 作品の設定（novel.json の画面）を開く。uri（エクスプローラー・プレビューから）か、アクティブな原稿から一番近い novel.json。
 * 原稿から上に無ければ、原稿と同じディレクトリに作るか聞く
 */
async function openWorkSettings(uri) {
  const target = uri instanceof vscode.Uri ? uri : activeManuscript()?.uri;
  let file =
    target && basename(target.fsPath) !== CONFIG_FILENAME && target.fsPath.endsWith('.txt')
      ? layoutFileFor({ uri: target })
      : null;
  if (!file && target?.fsPath.endsWith('.txt')) {
    const created = join(dirname(target.fsPath), CONFIG_FILENAME);
    const picked = await vscode.window.showInformationMessage(
      vscode.l10n.t(
        'There is no {1} in {0} or above. Create one?',
        vscode.workspace.asRelativePath(dirname(target.fsPath)),
        CONFIG_FILENAME,
      ),
      vscode.l10n.t('Create'),
    );
    if (!picked) return;
    writeFileSync(created, '{}\n');
    file = created;
  }
  file ??= await workConfigFileFor(uri);
  if (file) await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(file), SETTINGS_VIEW_TYPE);
}

/** VS Code に組み込みの Git 拡張の API（vscode.git の getAPI(1)）。Git 拡張が無いか無効なら null */
async function gitApi() {
  const ext = vscode.extensions.getExtension('vscode.git');
  if (!ext) return null;
  const git = ext.isActive ? ext.exports : await ext.activate();
  if (!git?.enabled) return null;
  const api = git.getAPI(1);
  if (api.state !== 'initialized')
    await new Promise((resolve) => {
      const listener = api.onDidChangeState((state) => {
        if (state !== 'initialized') return;
        listener.dispose();
        resolve(undefined);
      });
    });
  return api;
}

/** バックアップの失敗を、Git のログを開くボタン付きで出す */
async function showBackupError(message) {
  const picked = await vscode.window.showErrorMessage(message, vscode.l10n.t('Show Log'));
  if (picked) vscode.commands.executeCommand('git.showOutput');
}

/**
 * コミットする名前とメールアドレスが Git に無いとき、聞いてこのリポジトリの設定に書く。
 * 聞くのをやめたら false
 */
async function askCommitIdentity(repo) {
  const name = await vscode.window.showInputBox({
    title: vscode.l10n.t('Backup'),
    prompt: vscode.l10n.t('Enter the name recorded with each backup (a pen name is fine).'),
    ignoreFocusOut: true,
  });
  if (!name) return false;
  const email = await vscode.window.showInputBox({
    title: vscode.l10n.t('Backup'),
    prompt: vscode.l10n.t('Enter the email address recorded with each backup (the one of your GitHub account).'),
    ignoreFocusOut: true,
  });
  if (!email) return false;
  await repo.setConfig('user.name', name);
  await repo.setConfig('user.email', email);
  return true;
}

/**
 * 作品のリポジトリの変更をすべてコミットし、リモートへ push する（git を知らなくても押すだけでバックアップできるように）。
 * 先に未保存のファイルを保存する。リポジトリが無ければ GitHub に公開するか、リモートが無ければブランチを発行するかを Git 拡張に任せる。
 * 手順は backupPlan、操作は VS Code の Git 拡張の API で、GitHub へのサインインも Git 拡張がする
 */
async function backup() {
  await vscode.workspace.saveAll(false);
  const api = await gitApi();
  if (!api) {
    vscode.window.showErrorMessage(vscode.l10n.t('Turn on the Git extension of VS Code to back up.'));
    return;
  }
  const uri =
    activeManuscript()?.uri ??
    (outlineFile ? vscode.Uri.file(outlineFile) : null) ??
    vscode.workspace.workspaceFolders?.[0]?.uri;
  const repo = uri ? api.getRepository(uri) : api.repositories.length === 1 ? api.repositories[0] : null;
  if (!repo) {
    const publish = vscode.l10n.t('Publish to GitHub');
    const picked = await vscode.window.showInformationMessage(
      vscode.l10n.t('This work is not in a Git repository yet. Publish it to GitHub to back it up?'),
      publish,
    );
    if (picked === publish) vscode.commands.executeCommand('github.publish');
    return;
  }
  if (repo.state.mergeChanges.length > 0) {
    showBackupError(
      vscode.l10n.t(
        'Cannot back up because changes made elsewhere conflict with this copy. Resolve the conflicts in Source Control first.',
      ),
    );
    return;
  }
  const branch = repo.state.HEAD?.name ?? null;
  if (!branch) {
    showBackupError(vscode.l10n.t('Cannot back up because no branch is checked out.'));
    return;
  }

  const done = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Backing up…') },
    async (progress) => {
      try {
        // repository.add([]) は git add -A。untracked を数えない設定（git.untrackedChanges: hidden）でも新しい原稿を入れる
        await repo.add([]);
        await repo.status();
        const plan = backupPlan({
          staged: repo.state.indexChanges.length,
          remotes: repo.state.remotes.map((r) => r.name),
          branch,
          upstream: !!repo.state.HEAD.upstream,
          ahead: repo.state.HEAD.ahead ?? 0,
        });
        if (plan.nothingNew) return 'nothingNew';
        if (plan.commit) {
          progress.report({ message: vscode.l10n.t('Saving the changes') });
          const message = backupMessage(new Date());
          try {
            await repo.commit(message);
          } catch (err) {
            if (!['NoUserNameConfigured', 'NoUserEmailConfigured'].includes(err.gitErrorCode)) throw err;
            if (!(await askCommitIdentity(repo))) return 'cancelled';
            await repo.commit(message);
          }
        }
        if (plan.publish) return 'publish';
        if (plan.pull) {
          progress.report({ message: vscode.l10n.t('Fetching the changes made elsewhere') });
          await repo.pull();
        }
        const upstream = repo.state.HEAD.upstream;
        progress.report({ message: vscode.l10n.t('Sending to {0}', upstream?.remote ?? plan.push.remote) });
        // 追跡先が origin/ローカルと同じ名前とは限らないので、あるときは引数なしで追跡先へ push する
        if (plan.push.setUpstream) await repo.push(plan.push.remote, plan.push.branch, true);
        else await repo.push();
        return 'pushed';
      } catch (err) {
        const detail = String(err.stderr || err.message || err).trim();
        showBackupError(
          err.gitErrorCode === 'Conflict'
            ? vscode.l10n.t(
                'Changes made elsewhere conflict with this copy. Resolve the conflicts in Source Control, then back up again.',
              )
            : vscode.l10n.t('Could not back up. {0}', detail),
        );
        return 'failed';
      }
    },
  );
  if (done === 'nothingNew')
    vscode.window.showInformationMessage(vscode.l10n.t('Nothing new to back up. The backup is up to date.'));
  else if (done === 'pushed') vscode.window.showInformationMessage(vscode.l10n.t('Backed up.'));
  // リモートの作り方（GitHub に公開するか、どのリモートか）は Git 拡張が聞く
  else if (done === 'publish') vscode.commands.executeCommand('git.publish');
}

/** 選択範囲に |親《るび》 を振る。選択が無ければカーソルの前後に続く漢字に振る */
async function insertRuby() {
  const editor = vscode.window.activeTextEditor;
  if (!isManuscript(editor?.document)) return;
  const { document, selection } = editor;
  /** @type {vscode.Range} */
  let range = selection;
  if (selection.isEmpty) {
    const { line, character } = selection.active;
    const run = kanjiRunAt(document.lineAt(line).text, character);
    if (run) range = new vscode.Range(line, run.start, line, run.end);
  }
  const base = document.getText(range);
  if (!base || base.includes('\n')) {
    vscode.window.showInformationMessage(
      base ? vscode.l10n.t('Add ruby to a word within one line.') : vscode.l10n.t('Select the word to add ruby to.'),
    );
    return;
  }
  const ruby = await vscode.window.showInputBox({
    title: vscode.l10n.t('Add Ruby ({0})', base),
    prompt: vscode.l10n.t('Reading'),
    validateInput: (v) => (v.trim() ? null : vscode.l10n.t('Enter the reading')),
  });
  if (!ruby) return;
  await editor.edit((b) => b.replace(range, rubyMarkup(base, ruby.trim())));
}

/** 選択範囲を 《《》》 で囲む。選択が無ければ 《《》》 を入れて、その中にカーソルを置く */
async function insertEmphasis() {
  const editor = vscode.window.activeTextEditor;
  if (!isManuscript(editor?.document)) return;
  const selections = editor.selections;
  await editor.edit((b) => {
    for (const sel of selections) b.replace(sel, emphasisMarkup(editor.document.getText(sel)));
  });
  if (selections.every((sel) => sel.isEmpty)) {
    editor.selections = editor.selections.map((sel) => {
      const pos = sel.active.translate(0, -2);
      return new vscode.Selection(pos, pos);
    });
  }
}

/** @type {vscode.EventEmitter<void>} */
const outlineChanged = new vscode.EventEmitter();
let outlineView;
/** 目次を出している作品のファイル（原稿から離れても、最後に見ていた作品の目次を残す） */
let outlineFile = null;

const formatCount = (n, language) =>
  language === 'en'
    ? vscode.l10n.t('{0} words', n.toLocaleString('en-US'))
    : vscode.l10n.t('{0} chars', n.toLocaleString('ja-JP'));

/**
 * 目次の項目。files: 項目のファイル（章なら章のファイルすべて）。siblings: 同じ階層の項目（上へ・下へ移動の相手を探す）。
 * heading: 項目の先頭のファイルの見出しの題（題が無ければ ''、見出しで始まらなければ null）
 * @typedef {vscode.TreeItem & { files?: string[], heading?: string | null, siblings?: OutlineItem[], children?: OutlineItem[] }} OutlineItem
 */

/**
 * 目次の項目の contextValue。右クリックに出す操作を、先頭のファイルが章の頭か・見出しを持つかで選ぶ
 * （chapterHead: 章題を変える、joinable: 前の章の続きにする、continuation: ここから新しい章にする）
 */
function outlineContext(heading, isFirstFile) {
  const flags = ['manuscript'];
  if (heading !== null || isFirstFile) flags.push('chapterHead');
  if (heading !== null && !isFirstFile) flags.push('joinable');
  if (heading === null && !isFirstFile) flags.push('continuation');
  return flags.join(' ');
}

/** エクスプローラーの目次。章ごとの項目と、複数ファイルの章はその下にファイルを並べる（数は日本語は文字数、英語は語数） */
const outlineProvider = {
  onDidChangeTreeData: outlineChanged.event,
  getTreeItem: (item) => item,
  getChildren(parent) {
    if (parent) return parent.children;
    if (!outlineFile) return [];
    const { parts } = settingsFor({ uri: vscode.Uri.file(outlineFile) });
    const { language, chapters } = buildOutline(outlineFile, { linesOf, parts });
    const current = activeManuscript()?.uri.fsPath;
    const firstFile = chapters[0]?.file;
    const fileItem = ({ file, count, heading }) => {
      /** @type {OutlineItem} */
      const item = new vscode.TreeItem(basename(file));
      item.description = formatCount(count, language);
      item.resourceUri = vscode.Uri.file(file);
      item.iconPath = new vscode.ThemeIcon(file === current ? 'edit' : 'file');
      item.command = { command: 'novelPreview.openFromOutline', title: vscode.l10n.t('Open'), arguments: [file] };
      item.contextValue = outlineContext(heading, file === firstFile);
      item.files = [file];
      item.heading = heading;
      return item;
    };
    const items = chapters.map((ch) => {
      const single = ch.files.length === 1;
      const label = ch.title ? `${ch.label}${language === 'en' ? '. ' : '　'}${ch.title}` : ch.label;
      /** @type {OutlineItem} */
      const item = new vscode.TreeItem(
        label,
        single ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Expanded,
      );
      item.description = single
        ? `${basename(ch.file)}・${formatCount(ch.count, language)}`
        : formatCount(ch.count, language);
      item.tooltip = ch.files.map((f) => basename(f.file)).join('\n');
      item.iconPath = new vscode.ThemeIcon(single && ch.file === current ? 'edit' : 'book');
      item.command = { command: 'novelPreview.openFromOutline', title: vscode.l10n.t('Open'), arguments: [ch.file] };
      item.contextValue = outlineContext(ch.files[0].heading, ch.file === firstFile);
      item.files = ch.files.map((f) => f.file);
      item.heading = ch.files[0].heading;
      item.children = single ? [] : ch.files.map(fileItem);
      for (const child of item.children) child.siblings = item.children;
      return item;
    });
    for (const item of items) item.siblings = items;
    return items;
  },
};

/** いまの目次の章の頭のファイル（moveFiles に渡して、並べ替えで章立てが崩れないようにする） */
function outlineChapterHeads() {
  const { parts } = settingsFor({ uri: vscode.Uri.file(outlineFile) });
  return buildOutline(outlineFile, { linesOf, parts }).chapters.map((ch) => ch.file);
}

/** 目次のドラッグ＆ドロップで運ぶ、動かすファイルの配列（JSON） */
const OUTLINE_FILES_MIME = 'application/vnd.novelpreview.outline-files';

/**
 * 目次の項目をドラッグして、落とした項目と入れ替える（下へは後ろ、上へは前に入る。空いたところに落とせば末尾）。
 * 章は落とした先の章を分けずに動き、章の頭でないファイルを別の章へ落とすとその章の中に入る
 */
const outlineDragAndDrop = {
  dragMimeTypes: [OUTLINE_FILES_MIME],
  dropMimeTypes: [OUTLINE_FILES_MIME],
  /** @param {readonly OutlineItem[]} source */
  handleDrag(source, dataTransfer) {
    const files = [...new Set(source.flatMap((item) => item.files ?? []))];
    if (files.length > 0) dataTransfer.set(OUTLINE_FILES_MIME, new vscode.DataTransferItem(JSON.stringify(files)));
  },
  /** @param {OutlineItem | undefined} target */
  async handleDrop(target, dataTransfer) {
    const data = dataTransfer.get(OUTLINE_FILES_MIME);
    if (!data || !outlineFile) return;
    const files = listWorkFiles(outlineFile);
    const order = moveFiles(files, JSON.parse(await data.asString()), target?.files ?? null, outlineChapterHeads());
    if (order.some((f, i) => f !== files[i])) await renumberWork(files, order);
  },
};

/**
 * step: -1 で目次の項目を1つ上へ、1 で1つ下へ動かす。同じ階層の端なら、隣のファイルを越えて章の外へ出す
 * @param {OutlineItem} item
 * @param {number} step
 */
async function moveOutlineItem(item, step) {
  if (!item?.files || !outlineFile) return;
  const files = listWorkFiles(outlineFile);
  const neighbor = item.siblings?.[item.siblings.indexOf(item) + step];
  const edge = step < 0 ? files[files.indexOf(item.files[0]) - 1] : files[files.indexOf(item.files.at(-1)) + 1];
  const target = neighbor?.files ?? (edge ? [edge] : null);
  if (!target) {
    vscode.window.showInformationMessage(
      step < 0 ? vscode.l10n.t('This is the first file.') : vscode.l10n.t('This is the last file.'),
    );
    return;
  }
  await renumberWork(files, moveFiles(files, item.files, target, outlineChapterHeads()));
}

/**
 * file の見出しの行を edit（rawLines から { line, remove, insert } を作る関数）のとおりに書き換える。
 * 開いているエディタの未保存の編集にも重ねられるよう WorkspaceEdit で書き換え、書き換える前に未保存の編集が無ければ保存する
 */
async function editHeading(file, edit) {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  const change = edit(splitRawLines(doc.getText()));
  if (!change) return;
  const wasDirty = doc.isDirty;
  const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const workspaceEdit = new vscode.WorkspaceEdit();
  workspaceEdit.replace(
    doc.uri,
    new vscode.Range(change.line, 0, change.line + change.remove, 0),
    change.insert.map((l) => l + eol).join(''),
  );
  if (!(await vscode.workspace.applyEdit(workspaceEdit))) {
    vscode.window.showErrorMessage(vscode.l10n.t('Could not rewrite {0}.', basename(file)));
    return;
  }
  if (!wasDirty) await doc.save();
  updateStatusBar();
}

/** 目次の項目の章題を変える。見出しで始まらない先頭のファイル（1章）なら見出しを足す */
async function retitleChapter(item) {
  const file = item?.files?.[0];
  if (!file) return;
  const title = await vscode.window.showInputBox({
    title: vscode.l10n.t('Chapter Title ({0})', basename(file)),
    prompt: vscode.l10n.t('Leave it empty for a chapter without a title.'),
    value: item.heading ?? '',
  });
  if (title === undefined || title.trim() === item.heading) return;
  await editHeading(file, (lines) => retitleEdit(lines, title));
}

/** 見出しで始まらないファイルに見出しを足して、そこから新しい章にする */
async function startChapter(item) {
  const file = item?.files?.[0];
  if (!file) return;
  const title = await vscode.window.showInputBox({
    title: vscode.l10n.t('New Chapter from {0}', basename(file)),
    prompt: vscode.l10n.t('Chapter title. Leave it empty for a chapter without a title.'),
  });
  if (title === undefined) return;
  await editHeading(file, (lines) => retitleEdit(lines, title));
}

/** 章の頭のファイルの見出しを消して、前の章の続きにする。題が消えるので、題があれば確かめてから行う */
async function joinPreviousChapter(item) {
  const file = item?.files?.[0];
  if (!file) return;
  if (item.heading) {
    const ok = vscode.l10n.t('Join');
    const answer = await vscode.window.showWarningMessage(
      vscode.l10n.t('Join {0} to the previous chapter?', basename(file)),
      { modal: true, detail: vscode.l10n.t('The heading "{0}" is removed from the file.', item.heading) },
      ok,
    );
    if (answer !== ok) return;
  }
  await editHeading(file, joinEdit);
}

/** 目次の並びのまま、ファイル名の先頭の番号を振り直す */
async function renumberOutline() {
  if (!outlineFile) return;
  const files = listWorkFiles(outlineFile);
  await renumberWork(files, files);
}

let renumbering = false;

/**
 * 作品のファイル（files。いまの並び）を order の並びにし、ファイル名の先頭の番号を振り直す。
 * 一番近い novel.json の parts（部の境界）も、部の頭のファイルの新しい番号に書き換える。
 * 英語の原稿のディレクトリ（english.input）のときは、parts は日本語の原稿の番号を指すので書き換えない。
 * 変える名前を見せて確かめてから行う
 */
async function renumberWork(files, order) {
  if (renumbering || files.length === 0) return;
  const plan = renumberPlan(order);
  const moves = plan.filter((p) => p.from !== p.to);
  if (moves.length === 0) {
    vscode.window.showInformationMessage(vscode.l10n.t('Neither the order nor the numbers change.'));
    return;
  }
  const workFiles = new Set(files);
  const taken = moves.find((p) => !workFiles.has(p.to) && existsSync(p.to));
  if (taken) {
    vscode.window.showErrorMessage(vscode.l10n.t('Cannot reorder because {0} already exists.', basename(taken.to)));
    return;
  }

  const dir = dirname(files[0]);
  const configFile = layoutFileFor({ uri: vscode.Uri.file(files[0]) });
  const notes = [];
  let newParts = null;
  if (configFile) {
    let work;
    try {
      work = readWorkConfig(configFile);
    } catch (err) {
      vscode.window.showErrorMessage(
        vscode.l10n.t(
          'Cannot rewrite the part boundaries because {0} cannot be read. Fix it and reorder again: {1}',
          vscode.workspace.asRelativePath(configFile),
          err.message,
        ),
      );
      return;
    }
    const englishDirs = work.en.input.map((p) => resolve(work.dir, String(p)));
    if (englishDirs.includes(dir)) {
      if (work.parts)
        notes.push(
          vscode.l10n.t(
            'This is the English manuscript, so the part boundaries in novel.json (numbers of the Japanese manuscript) are not rewritten.',
          ),
        );
    } else {
      const remapped = remapParts(work.parts, files, plan);
      if (remapped && remapped.join() !== work.parts.join()) newParts = remapped;
      if (englishDirs.some((d) => d !== dir && existsSync(d)))
        notes.push(
          vscode.l10n.t(
            'The file names of the English manuscript are not changed. To keep the numbers in step, reorder the English outline the same way.',
          ),
        );
    }
  }

  const SHOWN = 12;
  const renames = moves.map((p) => `${basename(p.from)} → ${basename(p.to)}`);
  const detail = [
    ...renames.slice(0, SHOWN),
    ...(renames.length > SHOWN ? [vscode.l10n.t('and {0} more', renames.length - SHOWN)] : []),
    ...(newParts ? ['', vscode.l10n.t('Part boundaries in novel.json: {0}', newParts.join(', '))] : []),
    ...(notes.length > 0 ? ['', ...notes] : []),
  ].join('\n');
  const ok = vscode.l10n.t('Reorder');
  const answer = await vscode.window.showWarningMessage(
    vscode.l10n.t('Rename {0} files and renumber them?', moves.length),
    { modal: true, detail },
    ok,
  );
  if (answer !== ok) return;

  renumbering = true;
  try {
    const failure = await renameFiles(moves);
    if (failure) {
      vscode.window.showErrorMessage(vscode.l10n.t('Could not rename the files. {0}', failure));
      return;
    }
    if (newParts) {
      try {
        writeParts(configFile, newParts);
      } catch (err) {
        vscode.window.showErrorMessage(
          vscode.l10n.t(
            'The files were renamed, but the part boundaries in {0} could not be rewritten. Set "parts" to {1}: {2}',
            vscode.workspace.asRelativePath(configFile),
            JSON.stringify(newParts),
            err.message,
          ),
        );
      }
    }
    outlineFile = moves.find((p) => p.from === outlineFile)?.to ?? outlineFile;
  } finally {
    renumbering = false;
    updateStatusBar();
  }
}

/**
 * moves（{ from, to }）のとおりにファイルの名前を変える。番号を入れ替えるファイル同士がぶつからないよう、
 * いったん隠しファイルの名前にしてから付け直す。WorkspaceEdit で変えるので、開いているエディタ（未保存の編集も）が付いていく。
 * 途中で失敗したら、隠しファイルの名前のまま残ったものを元の名前に戻す。
 * 返す値: 失敗したらその説明、変えられたら null
 */
async function renameFiles(moves) {
  const tag = randomBytes(4).toString('hex');
  const staged = moves.map((p) => ({ ...p, temp: join(dirname(p.from), `.${basename(p.from)}.${tag}.renumber`) }));
  const apply = async (pairs) => {
    const edit = new vscode.WorkspaceEdit();
    for (const [from, to] of pairs) edit.renameFile(vscode.Uri.file(from), vscode.Uri.file(to));
    try {
      return await vscode.workspace.applyEdit(edit);
    } catch {
      return false;
    }
  };
  if ((await apply(staged.map((p) => [p.from, p.temp]))) && (await apply(staged.map((p) => [p.temp, p.to]))))
    return null;

  const left = [];
  for (const p of staged) {
    if (!existsSync(p.temp)) continue;
    if (existsSync(p.from) || !(await apply([[p.temp, p.from]]))) left.push(basename(p.temp));
  }
  return left.length > 0
    ? vscode.l10n.t('These files could not get their names back, so rename them by hand: {0}', left.join(', '))
    : vscode.l10n.t('Only some of the files may have been renamed, so check the order in the outline.');
}

/** 目次を作り直す。原稿を一度でも開いたら、エクスプローラーに目次を出す */
function refreshOutline() {
  const doc = activeManuscript();
  if (doc) {
    if (!outlineFile) vscode.commands.executeCommand('setContext', 'novelPreview.hasManuscript', true);
    outlineFile = doc.uri.fsPath;
  }
  if (!outlineView?.visible) return;
  outlineView.message = outlineFile
    ? undefined
    : vscode.l10n.t('Open a manuscript (.txt) to show the outline of its work.');
  outlineView.title = outlineFile
    ? vscode.l10n.t('Outline: {0}', basename(dirname(outlineFile)))
    : vscode.l10n.t('Novel Outline');
  outlineChanged.fire();
}

let tokenizer = null;

/** 形態素解析器。辞書の読み込みに数百 MB のメモリを使うので、「文章の傾向」を初めて見せるときに作る */
function proseTokenizer() {
  const dist = join(context.extensionPath, 'dist');
  tokenizer ??= createTokenizer({ wasm: join(dist, 'lindera_wasm_bg.wasm'), dictDir: join(dist, 'ipadic') });
  return tokenizer;
}

/** 原稿 file を、設定を読む関数に渡す文書の代わりにする。タブを閉じた原稿でも使えるよう、中身は linesOf で読む */
const manuscriptAt = (file) => ({ uri: vscode.Uri.file(file), getText: () => linesOf(file).join('\n') });

/** 原稿の版（ファイルと、開いていれば document.version、開いていなければ mtime） */
function fileStampOf(filePath) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === filePath);
  if (open) return `${filePath}:v${open.version}`;
  try {
    return `${filePath}:m${statSync(filePath).mtimeMs}`;
  } catch {
    return `${filePath}:missing`;
  }
}

/** 原稿ごとの、形態素解析をしたときの原稿の版・言語・設定・作中の名前（stamp）と解析結果（report）。プレビューを並べて別々の原稿を見ても解析し直し合わないよう、原稿ごとに持つ */
const proseCache = new Map();

/**
 * 「文章の傾向」のタブに送る中身。{ file, stats: { file: このファイル, work: 作品全体（1ファイルなら null）（computeStats）, layout: レイアウトの表記 },
 * english, report: 文章の傾向（proseReport。英語の原稿か、設定 novelPreview.prose がオフなら null） }
 */
function proseState(file) {
  const { layout, english, names } = resolvedSettingsFor(manuscriptAt(file));
  const files = listWorkFiles(file);
  const work = files.length > 1 && files.includes(file) ? files : null;
  const enabled = config().get('prose') !== false;
  const metrics = computeMetrics(layout, { english });
  const lines = linesOf(file);
  // 形態素解析の結果は原稿1ファイルと作中の名前にしか左右されない。他のファイルの編集やレイアウトの変更のたびに解析し直さないため、キーはその原稿の版と名前だけにする
  const stamp = [english, enabled, fileStampOf(file), ...names].join('\n');
  let cached = proseCache.get(file);
  if (cached?.stamp !== stamp) {
    cached = {
      stamp,
      report: english || !enabled ? null : proseReport(analyzeProse(lines, proseTokenizer(), { names })),
    };
    proseCache.set(file, cached);
  }
  return {
    file: basename(file),
    stats: {
      file: computeStats([lines], metrics),
      work: work && computeStats(work.map(linesOf), metrics),
      layout: describeLayout(layout, { english }),
    },
    english,
    report: cached.report,
  };
}

/** 「ページ設定」のタブに送る中身（原稿の言語のレイアウトと、そこから決まる字数×行数・文字サイズ、章の改ページ・見出しの後の空行の表示設定） */
function pageState(file) {
  const doc = manuscriptAt(file);
  const { layout, english, view } = resolvedSettingsFor(doc);
  const metrics = computeMetrics(layout, { english });
  const presets = allPresets(english);
  const layoutFile = layoutFileFor(doc);
  return {
    view: { chapterBreak: view.chapterBreak, blankAfterHeading: view.blankAfterHeading },
    file: basename(file),
    layout: metrics.layout,
    metrics,
    language: metrics.language,
    presets: Object.keys(presets),
    presetName: Object.keys(presets).find((name) => layoutsEqual(presets[name], layout, { english })) ?? null,
    userPresetNames: Object.keys(userPresets(english)),
    layoutFile: layoutFile ? vscode.workspace.asRelativePath(layoutFile) : null,
  };
}

/** 覚えている小説パネルの状態 { open, tab, width }（width はドラッグで変えていなければ null） */
function storedPanelState() {
  const stored = context.globalState.get(PANEL_STATE_KEY) ?? {};
  return {
    open: !!stored.open,
    tab: PANEL_TABS.includes(stored.tab) ? stored.tab : 'prose',
    width: Number.isFinite(stored.width) ? stored.width : null,
  };
}

/**
 * プレビュー session の右に出す小説パネル。原稿は session.doc（横のプレビューなら、原稿から離れても最後に見ていた原稿）。
 * パネルが開いていてプレビューが見えている間だけ、見せているタブの中身を作る。
 * 返す値: onMessage(msg) でパネルからのメッセージを受け、refresh() で中身を作り直し、show(tab) でパネルを開き、
 * dispose() はプレビューを閉じたときに呼ぶ
 */
function createNovelPanel(session) {
  let { open, tab } = storedPanelState();
  /** 最後に送った中身（種類ごとの JSON）。同じなら送り直さない */
  let posted = {};
  /**
   * 作品設定のタブのフォーム（タブを見せている間だけ）。{ file: 原稿から一番近い novel.json（無ければ null）, controller }。
   * 別の作品の原稿に移ったり novel.json ができたりしたら、syncWork で付け替える
   */
  let work = null;

  const postRaw = (msg) => session.panel.webview.postMessage({ type: 'panel', msg });
  const fileOf = () => session.doc?.uri.fsPath ?? null;

  /** type の中身を送る（前に送ったものと同じなら送らない） */
  function post(type, state) {
    const json = JSON.stringify(state);
    if (posted[type] === json) return;
    posted[type] = json;
    postRaw({ type, ...state });
  }

  function refresh() {
    // 隠れている間は novel.json と原稿を見張らなくてよいので、作品設定のフォームを閉じる
    if (!open || !session.panel.visible) return closeWork();
    const file = fileOf();
    post('message', {
      text: file ? '' : vscode.l10n.t('Open a manuscript (.txt) to show its prose, work settings and page setup.'),
    });
    if (!file) return;
    if (tab !== 'work') closeWork();
    try {
      if (tab === 'prose') post('prose', proseState(file));
      else if (tab === 'page') post('page', pageState(file));
      else syncWork(file);
    } catch (err) {
      post('message', {
        text:
          tab === 'prose'
            ? vscode.l10n.t('Could not show the prose of {0}: {1}', basename(file), err.message)
            : vscode.l10n.t('Could not show the settings of {0}: {1}', basename(file), err.message),
      });
    }
  }

  const postWork = (state) => postRaw({ type: 'workSettings', state });

  async function syncWork(file) {
    const settingsFile = layoutFileFor(manuscriptAt(file));
    if (work?.file === settingsFile) return;
    work?.controller?.dispose();
    const current = { file: settingsFile, controller: null };
    work = current;
    if (!settingsFile) {
      postWork({ file: null, missing: vscode.workspace.asRelativePath(dirname(file)) });
      return;
    }
    const document = await vscode.workspace.openTextDocument(settingsFile);
    // 待つ間にタブを替えられたり付け替えられたりしていれば、もう要らない
    if (work !== current) return;
    current.controller = createWorkSettingsController(document, {
      post: postWork,
      build: buildOutputs,
      linesOf,
      openText: () => vscode.commands.executeCommand('vscode.openWith', document.uri, 'default'),
      // novel.json はタブに無いことが多く、保存しないと見えないところに未保存の変更が残る。
      // プレビューも設定ファイルをディスクから読むので、保存して初めて部の境界などが表示に効く
      save: true,
    });
    current.controller.render();
  }

  function closeWork() {
    work?.controller?.dispose();
    work = null;
  }

  /**
   * パネルからのメッセージ。ready（webview を作ったとき）・state で開け閉め・タブ・幅を受けて覚え、reveal で原稿の行を開き、layout・preset でレイアウトを変え、
   * view でページ設定のタブの章の欄（表示設定の chapterBreak・blankAfterHeading）を書き、work は作品設定のフォームのメッセージ（create で novel.json を作る）
   */
  function onMessage(msg) {
    const file = fileOf();
    const doc = file ? manuscriptAt(file) : null;
    switch (msg.type) {
      case 'ready':
        posted = {};
        closeWork();
        open = msg.open;
        tab = msg.tab;
        return refresh();
      case 'state':
        open = msg.open;
        tab = msg.tab;
        context.globalState.update(PANEL_STATE_KEY, { open, tab, width: msg.width });
        return refresh();
      case 'reveal':
        return openInTextEditor(file, msg.line, session.panel);
      case 'layout':
        // 範囲外の値は丸めて保存するので、レイアウトが変わらなくても入力欄を保存した値に戻す
        posted.page = null;
        return doc && setLayout(doc, msg.layout);
      case 'view':
        return doc && updateSettings(doc, { view: msg.view });
      case 'preset': {
        const preset = doc && allPresets(isEnglishManuscript(doc))[msg.name];
        return preset && setLayout(doc, preset);
      }
      case 'savePreset':
        return doc && savePreset(doc);
      case 'deletePreset':
        return deletePreset(msg.name);
      case 'openSettings':
        return vscode.commands.executeCommand('workbench.action.openSettings', 'novelPreview.prose');
      case 'work':
        if (msg.msg.type !== 'create') return work?.controller?.onMessage(msg.msg);
        if (doc && !layoutFileFor(doc)) writeFileSync(join(dirname(file), CONFIG_FILENAME), '{}\n');
        return file && syncWork(file);
    }
  }

  return {
    onMessage,
    refresh,
    show: (next) => postRaw({ type: 'show', tab: next }),
    dispose: closeWork,
  };
}

/** 小説パネルを開く。いま操作しているプレビューの右に出す（プレビューが無ければ、横に出してから） */
async function showPanel() {
  const session = activeSession();
  if (session) {
    session.panel.reveal(undefined, true);
    session.novelPanel.show();
    return;
  }
  await context.globalState.update(PANEL_STATE_KEY, { ...storedPanelState(), open: true });
  openSidePreview();
}

async function revealLine(file, line) {
  const position = new vscode.Position(line, 0);
  await vscode.window.showTextDocument(vscode.Uri.file(file), { selection: new vscode.Range(position, position) });
}

/** 作品全体を表示している小説プレビューが見えていれば、その中で該当ファイルの頭へ動かす。無ければファイルを開く */
async function openFromOutline(file) {
  const session = [...sessions].find((s) => !s.follow && s.panel.visible && s.files.includes(file));
  if (session) {
    session.panel.reveal(undefined, false);
    session.panel.webview.postMessage({
      type: 'reveal',
      target: { fileIndex: session.files.indexOf(file), line: 0 },
      mark: false,
    });
    return;
  }
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
}

/** step: 1 で次のファイル、-1 で前のファイル（PDF出力と同じ並び）を開く */
async function openNeighborFile(step) {
  const doc = activeManuscript();
  if (!doc) return;
  const files = listWorkFiles(doc.uri.fsPath);
  const target = files[files.indexOf(doc.uri.fsPath) + step];
  if (!target) {
    vscode.window.showInformationMessage(
      step > 0 ? vscode.l10n.t('This is the last file.') : vscode.l10n.t('This is the first file.'),
    );
    return;
  }
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(target));
}

const formatPages = (n) => (Math.round(n * 10) / 10).toLocaleString('ja-JP');

/**
 * ステータスバーに文字数（英語は語数）・換算枚数・レイアウトを出す（目次と小説パネルも作り直す）。
 * 横のプレビューだけが残っていて、前面が原稿でもプレビューでもないときは出さない
 */
function updateStatusBar() {
  refreshOutline();
  for (const session of sessions) session.novelPanel.refresh();
  const doc = activeManuscript();
  const showing =
    doc && (isManuscript(vscode.window.activeTextEditor?.document) || [...sessions].some((s) => s.panel.active));
  if (!showing || !config().get('show.statusBar')) {
    statusBar.hide();
    return;
  }
  const layout = layoutFor(doc);
  const metrics = metricsFor(doc);
  const stats = computeStats([splitLines(doc.getText())], metrics);

  const editor = vscode.window.activeTextEditor;
  const selectedText = editor?.document === doc ? editor.selections.map((sel) => doc.getText(sel)).join('\n') : '';

  if (metrics.language === 'en') {
    const selectedWords = selectedText.split(/\s+/).filter(Boolean).length;
    const parts = [
      selectedWords > 0
        ? vscode.l10n.t(
            'Selected {0} / {1} words',
            selectedWords.toLocaleString('en-US'),
            stats.words.toLocaleString('en-US'),
          )
        : vscode.l10n.t('{0} words', stats.words.toLocaleString('en-US')),
      describeLayout(layout, { english: true }),
    ];
    statusBar.text = `$(book) ${parts.join(' ・ ')}`;
    statusBar.tooltip = vscode.l10n.t(
      'Words (excluding meta lines) · current layout (English)\nClick to choose a layout',
    );
    statusBar.show();
    return;
  }

  const selected = countTextChars(stripInlineMarkup(selectedText));
  const parts = [
    selected > 0
      ? vscode.l10n.t('Selected {0} / {1} chars', selected.toLocaleString('ja-JP'), stats.chars.toLocaleString('ja-JP'))
      : vscode.l10n.t('{0} chars', stats.chars.toLocaleString('ja-JP')),
    vscode.l10n.t('{0} sheets of 400 chars', formatPages(stats.genkoPages)),
    vscode.l10n.t('{0}: {1} pages', describeLayout(layout), formatPages(stats.gridPages)),
  ];
  statusBar.text = `$(book) ${parts.join(' ・ ')}`;
  statusBar.tooltip = vscode.l10n.t(
    'Characters (excluding ruby and meta lines) · sheets of 400-character manuscript paper · pages in the current layout\nClick to choose a layout',
  );
  statusBar.show();
}

/**
 * 拡張の開発中（Extension Development Host）だけ、ビルドした拡張（dist）か webview の media が書き換わったら
 * ウィンドウを再読み込みする。開いている原稿のプレビューは最新のソースで開き直る
 */
function reloadOnRebuild(ctx) {
  if (ctx.extensionMode !== vscode.ExtensionMode.Development) return;
  const digest = (file) => {
    try {
      return createHash('sha1').update(readFileSync(file)).digest('hex');
    } catch {
      return null;
    }
  };
  let timer;
  for (const dir of ['dist', 'media']) {
    const root = join(ctx.extensionPath, dir);
    const watched = (name) => (dir === 'dist' ? name.endsWith('.cjs') : true);
    // 起動直後の watch の初回ビルドは同じ中身を書き直すだけなので、中身が変わったときだけ再読み込みする
    const digests = new Map(
      readdirSync(root)
        .filter(watched)
        .map((name) => [name, digest(join(root, name))]),
    );
    const watcher = watch(root, (_event, name) => {
      if (!name || !watched(name)) return;
      const next = digest(join(root, name));
      if (next === digests.get(name)) return;
      digests.set(name, next);
      // esbuild は出力ファイルを1つずつ書くので、書き終わるまで待ってから1回だけ再読み込みする
      clearTimeout(timer);
      timer = setTimeout(() => vscode.commands.executeCommand('workbench.action.reloadWindow'), 300);
    });
    ctx.subscriptions.push({ dispose: () => watcher.close() });
  }
}

export function activate(ctx) {
  context = ctx;
  setBundle(vscode.l10n.bundle);
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 200);
  statusBar.command = 'novelPreview.selectLayout';
  outlineView = vscode.window.createTreeView('novelPreview.outline', {
    treeDataProvider: outlineProvider,
    dragAndDropController: outlineDragAndDrop,
    canSelectMany: true,
  });
  reloadOnRebuild(ctx);

  // 設定ファイルを手で書き換えたとき・置き場所を変えたときにも追従する
  const layoutWatcher = vscode.workspace.createFileSystemWatcher(`**/${CONFIG_FILENAME}`);

  // エディタで開いていない原稿の追加・削除・外部からの書き換え（Claude Code など）は onDidChangeTextDocument に来ない。
  // 同じディレクトリの原稿は作品全体の表示にも単独表示の章番号にも効くので、そのディレクトリを見ているプレビューを組み直す
  const manuscriptWatcher = vscode.workspace.createFileSystemWatcher('**/*.txt');
  const onManuscriptFileEvent = (uri) => {
    const dir = dirname(uri.fsPath);
    for (const session of sessions) {
      if (session.doc && dirname(session.doc.uri.fsPath) === dir) session.scheduleRender();
    }
    if (outlineFile && dirname(outlineFile) === dir) scheduleStatusBar();
  };

  let statusTimer;
  const scheduleStatusBar = () => {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(updateStatusBar, RENDER_DELAY_MS);
  };

  ctx.subscriptions.push(
    statusBar,
    vscode.window.registerCustomEditorProvider(EDITOR_VIEW_TYPE, editorProvider, {
      webviewOptions: { retainContextWhenHidden: true, enableFindWidget: true },
    }),
    vscode.commands.registerCommand('novelPreview.open', openSidePreview),
    vscode.commands.registerCommand('novelPreview.reopenAsPreview', replaceWithPreview),
    vscode.commands.registerCommand('novelPreview.selectLayout', selectLayout),
    vscode.commands.registerCommand('novelPreview.exportPdf', () => exportPdf()),
    vscode.window.registerCustomEditorProvider(
      SETTINGS_VIEW_TYPE,
      createSettingsEditorProvider(ctx, { build: buildOutputs, linesOf }),
    ),
    vscode.commands.registerCommand('novelPreview.build', (uri) => buildOutputs(uri)),
    vscode.commands.registerCommand('novelPreview.openWorkSettings', openWorkSettings),
    vscode.commands.registerCommand('novelPreview.insertRuby', insertRuby),
    vscode.commands.registerCommand('novelPreview.insertEmphasis', insertEmphasis),
    vscode.commands.registerCommand('novelPreview.openFromOutline', openFromOutline),
    vscode.commands.registerCommand('novelPreview.nextFile', () => openNeighborFile(1)),
    vscode.commands.registerCommand('novelPreview.previousFile', () => openNeighborFile(-1)),
    vscode.commands.registerCommand('novelPreview.moveUp', (item) => moveOutlineItem(item, -1)),
    vscode.commands.registerCommand('novelPreview.moveDown', (item) => moveOutlineItem(item, 1)),
    vscode.commands.registerCommand('novelPreview.renumberFiles', renumberOutline),
    vscode.commands.registerCommand('novelPreview.retitleChapter', retitleChapter),
    vscode.commands.registerCommand('novelPreview.startChapter', startChapter),
    vscode.commands.registerCommand('novelPreview.joinPreviousChapter', joinPreviousChapter),
    outlineChanged,
    outlineView,
    outlineView.onDidChangeVisibility(refreshOutline),
    vscode.commands.registerCommand('novelPreview.revealLine', revealLine),
    vscode.commands.registerCommand('novelPreview.showPanel', showPanel),
    vscode.commands.registerCommand('novelPreview.backup', backup),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      updateStatusBar();
      if (!isManuscript(editor?.document)) return;
      const filePath = editor.document.uri.fsPath;
      for (const session of sessions) {
        const changed = session.follow && session.doc?.uri.fsPath !== filePath;
        if (session.follow) {
          session.doc = editor.document;
          session.novelPanel.refresh();
        }
        if (changed && !(session.scope === 'work' && session.files.includes(filePath))) session.render();
        else session.postReveal();
      }
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length === 0) return;
      scheduleStatusBar();
      const undoRedo =
        e.reason === vscode.TextDocumentChangeReason.Undo || e.reason === vscode.TextDocumentChangeReason.Redo;
      for (const session of sessions) {
        if (!session.files.includes(e.document.uri.fsPath)) continue;
        if (undoRedo || !session.applying) session.externalChange = true;
        if (!session.applying) session.dropHistory(e.document.uri.fsPath);
        if (undoRedo) session.render();
        else session.scheduleRender();
      }
    }),
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (!isManuscript(e.textEditor.document)) return;
      scheduleStatusBar();
      if (e.textEditor !== vscode.window.activeTextEditor) return;
      for (const session of sessions) session.postReveal();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('novelPreview')) refreshLayout();
      // wasm のメモリは縮まないので、解析器を捨ててもプロセスのメモリは再読み込みまで戻らない
      if (e.affectsConfiguration('novelPreview.prose') && !config().get('prose')) {
        tokenizer?.free();
        tokenizer = null;
      }
    }),
    manuscriptWatcher,
    manuscriptWatcher.onDidCreate(onManuscriptFileEvent),
    manuscriptWatcher.onDidChange(onManuscriptFileEvent),
    manuscriptWatcher.onDidDelete(onManuscriptFileEvent),
    layoutWatcher,
    layoutWatcher.onDidChange(refreshLayout),
    layoutWatcher.onDidCreate(refreshLayout),
    layoutWatcher.onDidDelete(refreshLayout),
    { dispose: () => sidePreview?.panel.dispose() },
  );

  updateStatusBar();
}

export function deactivate() {}
