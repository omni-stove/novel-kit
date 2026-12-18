import { execFileSync, execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function parseCliArgs(argv, defs, defaults = {}) {
  const result = { files: [] };
  for (const def of defs) {
    if (def.key in result) continue;
    if (def.takesValue) result[def.key] = null;
    else if (!('value' in def)) result[def.key] = false;
  }
  Object.assign(result, defaults);

  const byFlag = new Map();
  for (const def of defs) {
    for (const flag of def.flags) byFlag.set(flag, def);
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const def = byFlag.get(eq > 0 ? arg.slice(0, eq) : arg);
    if (!def) {
      if (!arg.startsWith('-')) result.files.push(arg);
      continue;
    }
    if (!def.takesValue) {
      result[def.key] = 'value' in def ? def.value : true;
      continue;
    }
    const raw = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    result[def.key] = def.parse ? def.parse(raw) : raw;
  }

  return result;
}

export function parseList(value) {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseGridSize(value) {
  const [cols, rows] = value.split('x').map(Number);
  if (!cols || !rows) fail('--size は 40x40 の形式（字数x行数）で指定してください');
  return { cols, rows };
}

export function parseSceneBreakIndent(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) fail('--scene-break-indent は 0 以上の整数（字数）で指定してください');
  return n;
}

/** 1以上の整数を受け取るオプションの parse を作る。flag はエラーに出すオプション名 */
export const parseCount = (flag) => (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) fail(`${flag} は 1 以上の整数で指定してください`);
  return n;
};

export const ARG = {
  output: { key: 'output', flags: ['-o', '--output'], takesValue: true },
  title: { key: 'title', flags: ['--title'], takesValue: true },
  author: { key: 'author', flags: ['--author'], takesValue: true },
  open: { key: 'open', flags: ['--open'] },
  size: { key: 'size', flags: ['--size'], takesValue: true, parse: parseGridSize },
  /** 部の境界となるファイル名プレフィックス（novel split の --splits と同形式） */
  parts: { key: 'parts', flags: ['--part', '--parts'], takesValue: true, parse: parseList },
  /** 場面区切り（原稿の * の行）と章の途中のファイルの継ぎ目に組む記号（省略時は出力ごとの既定） */
  sceneBreak: { key: 'sceneBreak', flags: ['--scene-break'], takesValue: true },
  /** 区切りの行を中央ではなく行頭から何字下げて置くか（省略時は中央） */
  sceneBreakIndent: {
    key: 'sceneBreakIndent',
    flags: ['--scene-break-indent'],
    takesValue: true,
    parse: parseSceneBreakIndent,
  },
};

export function fail(message) {
  console.error(`エラー: ${message}`);
  process.exit(1);
}

export function requireOutput(args, example) {
  if (!args.output) fail(`出力ファイルを指定してください (-o ${example})`);
}

/**
 * スクリプトとして直接実行されたときだけ main を走らせる（vitest から import されたときは走らせない）。
 * main が投げた例外は「エラー: message」を出して終了コード1にする。
 */
export function runMain(importMetaUrl, main) {
  if (!process.argv[1] || importMetaUrl !== pathToFileURL(process.argv[1]).href) return;
  Promise.resolve()
    .then(main)
    .catch((err) => {
      console.error('エラー:', err.message);
      process.exit(1);
    });
}

// 呼び出し元のディレクトリに依らず、このパッケージが依存している vivliostyle を使う
// （VS Code 拡張にも bundle されるので、読み込み時ではなく使うときに探す）
function vivliostyleBin() {
  const pkgPath = createRequire(import.meta.url).resolve('@vivliostyle/cli/package.json');
  return join(dirname(pkgPath), JSON.parse(readFileSync(pkgPath, 'utf-8')).bin.vivliostyle);
}

// VS Code 拡張は @vivliostyle/cli を同梱できないので、同じ手順で組む代わりのもの（vscode/src/pdf-renderer.mjs）を
// NOVEL_PDF_RENDERER に渡してくる
export function vivliostyleBuild(htmlPath, outputPath, { quiet = false } = {}) {
  const command = process.env.NOVEL_PDF_RENDERER ? [process.env.NOVEL_PDF_RENDERER] : [vivliostyleBin(), 'build'];
  execFileSync(process.execPath, [...command, htmlPath, '-o', outputPath], { stdio: quiet ? 'pipe' : 'inherit' });
}

/**
 * HTML から PDF を作り、書き出した HTML のパスを返す。
 * 組版の崩れを調べられるよう HTML は PDF の隣に残す（不要なら呼び出し側で消す）。
 */
export function buildPdfFromHtml(html, outputPath, opts) {
  const htmlPath = outputPath.replace(/\.pdf$/, '.html');
  writeFileSync(htmlPath, html);
  vivliostyleBuild(htmlPath, outputPath, opts);
  return htmlPath;
}

/** ファイルを open コマンドで開く。AUTO_OPEN=0 のときは --open 指定があっても開かない */
export function openFile(path) {
  if (process.env.AUTO_OPEN === '0') return;
  try {
    execSync(`open "${resolve(path)}"`);
  } catch {
    // open コマンドが無い環境（CI 等）でも、ファイルはできているので失敗にしない
  }
}

if (import.meta.vitest) {
  const { describe, test, expect } = import.meta.vitest;

  describe('parseCliArgs', () => {
    const defs = [
      ARG.output,
      ARG.open,
      { key: 'vertical', flags: ['--horizontal'], value: false },
      { key: 'limit', flags: ['--limit'], takesValue: true, parse: (v) => parseInt(v, 10) },
      ARG.parts,
    ];

    test('値付きフラグと真偽フラグとpositionalを振り分ける', () => {
      const args = parseCliArgs(['-o', 'out.pdf', '--open', 'a.txt', 'b.txt'], defs, { vertical: true });
      expect(args.output).toBe('out.pdf');
      expect(args.open).toBe(true);
      expect(args.vertical).toBe(true);
      expect(args.files).toEqual(['a.txt', 'b.txt']);
    });

    test('value指定の真偽フラグは指定値をセットする', () => {
      expect(parseCliArgs(['--horizontal'], defs, { vertical: true }).vertical).toBe(false);
    });

    test('--flag=value 形式も受け付ける', () => {
      const args = parseCliArgs(['--output=out.pdf', '--parts=060, 085'], defs);
      expect(args.output).toBe('out.pdf');
      expect(args.parts).toEqual(['060', '085']);
    });

    test('parse指定があれば変換して格納する', () => {
      expect(parseCliArgs(['--limit', '5'], defs).limit).toBe(5);
    });

    test('未知のフラグは無視し、defaultsが残る', () => {
      const args = parseCliArgs(['--unknown', 'a.txt'], defs, { limit: null });
      expect(args.limit).toBeNull();
      expect(args.files).toEqual(['a.txt']);
    });

    test('defaults省略時は値付きフラグがnull、真偽フラグがfalseで初期化される', () => {
      const args = parseCliArgs([], defs);
      expect(args.output).toBeNull();
      expect(args.limit).toBeNull();
      expect(args.parts).toBeNull();
      expect(args.open).toBe(false);
      expect(args.vertical).toBeUndefined();
    });
  });

  describe('ARG', () => {
    test('--part は --parts と同じくカンマ区切りの一覧、--scene-break は記号をそのまま受け取る', () => {
      const args = parseCliArgs(['--part', '070,085', '--scene-break', '＊　＊'], [ARG.parts, ARG.sceneBreak]);
      expect(args.parts).toEqual(['070', '085']);
      expect(args.sceneBreak).toBe('＊　＊');
    });
    test('--scene-break-indent は字数を整数で受け取る（0 は行頭）', () => {
      expect(parseCliArgs(['--scene-break-indent', '19'], [ARG.sceneBreakIndent]).sceneBreakIndent).toBe(19);
      expect(parseCliArgs(['--scene-break-indent', '0'], [ARG.sceneBreakIndent]).sceneBreakIndent).toBe(0);
      expect(parseCliArgs([], [ARG.sceneBreakIndent]).sceneBreakIndent).toBeNull();
    });
  });

  describe('parseGridSize', () => {
    test('字数x行数を { cols, rows } にする', () => {
      expect(parseGridSize('42x34')).toEqual({ cols: 42, rows: 34 });
      expect(parseCliArgs(['--size', '20x20'], [ARG.size]).size).toEqual({ cols: 20, rows: 20 });
    });
  });

  describe('parseList', () => {
    test('カンマ区切りを空白除去つきで分割し、空要素は捨てる', () => {
      expect(parseList('a, b,,c ')).toEqual(['a', 'b', 'c']);
    });
  });

  describe('runMain', () => {
    test('別モジュールから import されたときは main を実行しない', () => {
      let ran = false;
      runMain('file:///not/the/entry.mts', () => {
        ran = true;
      });
      expect(ran).toBe(false);
    });
  });
}
