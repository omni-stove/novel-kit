#!/usr/bin/env node

/**
 * 原稿用紙換算スクリプト
 *
 * 使い方:
 *   novel count [--size WxH] <file-or-dir>...
 *   novel count --size 42x34 --min 70 --max 150 <file-or-dir>...
 *
 * オプション:
 *   --size WxH             1枚の字詰め（省略時: 20x20 = 400字詰め原稿用紙）
 *   --min N / --max N      応募規定の枚数。どちらかを渡すと、novel docx で刷ったときの本文の枚数が収まるかを判定し、
 *                          収まらなければ終了コード1にする（梗概・登場人物のファイルは数えない）
 *   --no-chapter-break     章ごとに改ページしない枚数で判定する（novel docx の同名オプションに合わせる）
 *   --blank-after-heading  章見出しの後に空行を補った枚数で判定する（novel docx の同名オプションに合わせる）
 */

import { basename } from 'node:path';
import { mergeDocxLines } from './docx.mjs';
import { ARG, parseCliArgs, parseCount, runMain } from './lib/cli.mjs';
import { CHARACTERS_FILENAME, countGenkoRows, requireInputFiles, SYNOPSIS_FILENAME } from './lib/manuscript.mjs';
import { estimateBodyPages } from './lib/tategaki-docx.mjs';
import { readLines } from './lib/text-parser.mjs';

/** 枚数が規定（min〜max。null ならその側の制限なし）に収まるかを { ok, message } で返す */
export function judgePages(pages, min, max) {
  const range = `規定 ${min ?? ''}〜${max ?? ''}枚`;
  if (min != null && pages < min) return { ok: false, message: `❌ ${range}に${min - pages}枚不足` };
  if (max != null && pages > max) return { ok: false, message: `❌ ${range}を${pages - max}枚超過` };
  return { ok: true, message: `✅ ${range}に収まっています` };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(
    argv,
    [
      ARG.size,
      { key: 'min', flags: ['--min'], takesValue: true, parse: parseCount('--min') },
      { key: 'max', flags: ['--max'], takesValue: true, parse: parseCount('--max') },
      { key: 'chapterBreak', flags: ['--no-chapter-break'], value: false },
      { key: 'blankAfterHeading', flags: ['--blank-after-heading'] },
    ],
    { size: { cols: 20, rows: 20 }, chapterBreak: true },
  );
  const { cols, rows: rowsPerPage } = args.size;
  const judging = args.min != null || args.max != null;
  const files = requireInputFiles(args.files, judging ? [SYNOPSIS_FILENAME, CHARACTERS_FILENAME] : undefined);
  printCounts(files, args.files, cols, rowsPerPage);
  if (!judging) return;

  const { chapterBreak, blankAfterHeading } = args;
  const lines = mergeDocxLines(files, { chapterBreak, blankAfterHeading });
  const pages = estimateBodyPages(lines, { cols, rows: rowsPerPage, chapterBreak });
  const { ok, message } = judgePages(pages, args.min, args.max);
  console.log(`\n印刷枚数（推定）: ${pages} 枚（${chapterBreak ? '章ごとに改ページ' : '改ページなし'}）`);
  console.log(message);
  if (!ok) process.exitCode = 1;
}

/** ファイルごと（複数なら合計も）の行数・連続換算の枚数・字数を出す。inputs は見出しに出す引数 */
function printCounts(files, inputs, cols, rowsPerPage) {
  const counts = files.map((f) => countGenkoRows(readLines(f), cols));
  const pagesOf = (rows) => (rows / rowsPerPage).toFixed(1);

  if (files.length === 1) {
    const [{ rows, chars }] = counts;
    console.log(`📄 ${basename(files[0])}`);
    console.log(`総行数: ${rows} 行`);
    console.log(`${cols}字×${rowsPerPage}行: ${pagesOf(rows)} 枚`);
    console.log(`文字数: ${chars.toLocaleString()} 字`);
    return;
  }

  const row = (name, { rows, chars }) =>
    `  ${name} ${rows.toString().padStart(5)}行  ${pagesOf(rows).padStart(6)}枚  ${chars.toLocaleString().padStart(8)}字`;

  console.log(`📁 ${inputs.join(' ')}（${cols}字×${rowsPerPage}行）`);
  console.log('─'.repeat(50));
  files.forEach((f, i) => {
    console.log(row(basename(f).padEnd(20), counts[i]));
  });
  console.log('─'.repeat(50));
  console.log(
    row('合計'.padEnd(18), {
      rows: counts.reduce((n, c) => n + c.rows, 0),
      chars: counts.reduce((n, c) => n + c.chars, 0),
    }),
  );
}

runMain(import.meta.url, main);

if (import.meta.vitest) {
  const { describe, test, expect, vi, afterEach } = import.meta.vitest;
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  describe('main', () => {
    let dir;
    let logs;

    const setup = (files) => {
      dir = mkdtempSync(join(tmpdir(), 'novel-count-test-'));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      logs = [];
      vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
    };

    afterEach(() => {
      process.exitCode = undefined;
      vi.restoreAllMocks();
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = null;
    });

    test('--size 未指定なら 20字×20行（400字詰め原稿用紙）で数える', () => {
      setup({ '01.txt': `${'あ'.repeat(30)}\n` });
      main([join(dir, '01.txt')]);
      expect(logs).toEqual(['📄 01.txt', '総行数: 2 行', '20字×20行: 0.1 枚', '文字数: 30 字']);
    });

    test('--size WxH の字詰めで数える', () => {
      setup({ '01.txt': `${'あ'.repeat(30)}\n` });
      main(['--size', '40x10', join(dir, '01.txt')]);
      expect(logs).toContain('総行数: 1 行');
      expect(logs).toContain('40字×10行: 0.1 枚');
    });

    test('複数ファイルはファイルごとの行と合計を出す', () => {
      setup({ '01.txt': 'あ\n', '02.txt': 'いい\n' });
      main([dir]);
      expect(logs.some((l) => l.startsWith('  01.txt'))).toBe(true);
      expect(logs.some((l) => l.startsWith('  02.txt'))).toBe(true);
      expect(logs.at(-1)).toMatch(/^ {2}合計 +2行 +0\.1枚 +3字$/);
    });

    test('--min / --max は章ごとの改ページを入れた枚数で判定し、外れたら終了コード1にする', () => {
      setup({ '01.txt': '【】\n一\n', '02.txt': '【】\n二\n', 'synopsis.txt': '梗概\n' });
      main(['--size', '20x20', '--min', '2', '--max', '2', dir]);
      expect(logs).toContain('\n印刷枚数（推定）: 2 枚（章ごとに改ページ）');
      expect(logs.at(-1)).toBe('✅ 規定 2〜2枚に収まっています');
      expect(logs.some((l) => l.includes('synopsis.txt'))).toBe(false);
      expect(process.exitCode).toBeUndefined();

      main(['--size', '20x20', '--min', '2', '--no-chapter-break', dir]);
      expect(logs.at(-1)).toBe('❌ 規定 2〜枚に1枚不足');
      expect(process.exitCode).toBe(1);
    });
  });

  describe('judgePages', () => {
    test('境界の枚数は規定内で、外れたら差を出す', () => {
      expect(judgePages(70, 70, 150).ok).toBe(true);
      expect(judgePages(150, 70, 150).ok).toBe(true);
      expect(judgePages(152, null, 150)).toEqual({ ok: false, message: '❌ 規定 〜150枚を2枚超過' });
    });
  });
}
