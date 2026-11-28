/**
 * 目次から章立てを直すための、原稿の見出しの行の書き換え（vscode API に依存しない）。
 * 章立ては「見出しで始まるファイルから新しい章」で決まるので、見出しの行を足す・消す・書き換えることで章を分ける・つなぐ・章題を変える。
 * 書き換えはどれも行の編集 { line, remove, insert } で返す（line 行目から remove 行を消し、そこへ insert の行を入れる）。
 */

import { hashHeadingToViewpoint, isMetaLine, isViewpointLine } from '../../src/lib/text-parser.mjs';

/** 見出しの行の添字。空行とメタ行を飛ばした最初の行が見出しならその行、そうでなければ -1（headingOf と同じ判定） */
function headingIndex(rawLines) {
  const i = rawLines.findIndex((l) => l.trim() !== '' && !isMetaLine(l));
  return i !== -1 && isViewpointLine(hashHeadingToViewpoint(rawLines[i])) ? i : -1;
}

/**
 * 章題を title にする編集。いまの見出しの書き方（`#`・全角の `＃`・`【】`）は残し、`【題】本文` の本文も残す。
 * 見出しが無ければ、先頭に `# 題` と空行を足して新しい章にする。title が空なら題の無い見出し（`#`・`【】`）にする
 */
export function retitleEdit(rawLines, title) {
  const t = title.trim();
  const i = headingIndex(rawLines);
  if (i === -1) return { line: 0, remove: 0, insert: [t ? `# ${t}` : '#', ''] };
  const line = rawLines[i];
  const text = line.startsWith('【') ? line.replace(/^【.*】/, () => `【${t}】`) : t ? `${line[0]} ${t}` : line[0];
  return { line: i, remove: 1, insert: [text] };
}

/**
 * 見出しを消して前の章の続きにする編集。見出しの直後の空行も1つ消す（retitleEdit が足す空行と対にする）。
 * `【題】本文` の書き方なら本文の行は残す。見出しが無ければ null
 */
export function joinEdit(rawLines) {
  const i = headingIndex(rawLines);
  if (i === -1) return null;
  const rest = rawLines[i].startsWith('【') ? rawLines[i].replace(/^【.*】/, '').trim() : '';
  if (rest) return { line: i, remove: 1, insert: [rest] };
  return { line: i, remove: rawLines[i + 1]?.trim() === '' ? 2 : 1, insert: [] };
}

if (import.meta.vitest) {
  const { describe, test, expect } = import.meta.vitest;

  const apply = (lines, edit) => [
    ...lines.slice(0, edit.line),
    ...edit.insert,
    ...lines.slice(edit.line + edit.remove),
  ];

  describe('retitleEdit', () => {
    test('いまの書き方のまま章題を書き換え、メタ行の後ろの見出しも見つける', () => {
      const lines = ['Memo: x', '＃　朝', '', '本文'];
      expect(apply(lines, retitleEdit(lines, ' 夜 '))).toEqual(['Memo: x', '＃ 夜', '', '本文']);
      expect(apply(['【朝】Dear', 'b'], retitleEdit(['【朝】Dear', 'b'], 'Night'))).toEqual(['【Night】Dear', 'b']);
    });
    test('空の題なら題の無い見出しにする', () => {
      expect(retitleEdit(['# 朝', '本文'], '').insert).toEqual(['#']);
      expect(retitleEdit(['【朝】', '本文'], '').insert).toEqual(['【】']);
    });
    test('見出しが無ければ先頭に見出しと空行を足す', () => {
      expect(apply(['本文'], retitleEdit(['本文'], '朝'))).toEqual(['# 朝', '', '本文']);
      expect(apply(['本文'], retitleEdit(['本文'], ''))).toEqual(['#', '', '本文']);
    });
  });

  describe('joinEdit', () => {
    test('見出しと直後の空行を消す（retitleEdit で足したものを戻す）', () => {
      const lines = ['本文', ''];
      expect(apply(apply(lines, retitleEdit(lines, '朝')), joinEdit(['# 朝', '', '本文', '']))).toEqual(lines);
      expect(apply(['# 朝', '本文'], joinEdit(['# 朝', '本文']))).toEqual(['本文']);
    });
    test('【題】本文 の本文は残し、見出しが無ければ null', () => {
      expect(apply(['【One】Dear Anna,'], joinEdit(['【One】Dear Anna,']))).toEqual(['Dear Anna,']);
      expect(joinEdit(['本文', '# 朝'])).toBeNull();
    });
  });
}
