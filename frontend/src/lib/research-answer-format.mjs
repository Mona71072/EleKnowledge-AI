// じっくり調べるの回答本文を、画面で読みやすい Markdown に整える（純粋関数）。
// 本文はサーバーがコードで組み立てる（lambda/rag/rag-function/research_worker.py の本文の組み立て）。
// 「■見出し」「▼小見出し」は記号つきのただの行なので、そのまま Markdown に通すと
// 前後の行とつながったり、引用（>）の続きに取り込まれたりする。ここで見出しに直す。
// 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のときだけ使う。オフの表示は変えない。

const SECTION = /^■[ 　]*(.+)$/u;
const SUBSECTION = /^▼[ 　]*(.+)$/u;
/** 主張の下の抜粋の行（research_worker.py の主張の行が「  > 『…』」の形で付ける） */
const QUOTE = /^[ 	]*>/u;
/** 資料の一覧と同じ内容になる見出し（research_worker.py の「■根拠資料」と一字一句同じにする） */
const SOURCE_LIST_HEADING = '根拠資料';
/** 「■根拠資料」の中で、資料の行ではない行（件数の注記・見つからなかった旨）。一覧を省いても残す */
const SOURCE_LIST_NOTE = /^-[ 　]+(ほかに[ 　]*\d+[ 　]*件の資料|該当する根拠資料は見つかりませんでした)/u;

/**
 * じっくり調べるの本文を整える。
 *
 * - 「■X」は見出し（### X）、「▼X」は太字の小見出しにし、前後に空行を入れる。
 * - `omitSourceList` が true のとき、「■根拠資料」の資料の行を省く（同じ資料が、回答の下の参考資料に
 *   番号・ページつきで出るため）。件数の注記（「ほかに N 件の資料を…」）と、見つからなかった旨は残す。
 *   「■検索で見つかった資料（裏付けには使えませんでした）」は意味が違うので省かない。
 *
 * - `omitQuotes` が true のとき、主張の下の抜粋（「  > 『…』」の引用の行）を省く。
 *   抜粋は、資料を横に並べて見られるようになればそこで読めるので、本文には出さない（itai 2026-11-19）。
 *
 * @param {string} content
 * @param {{omitSourceList?: boolean, omitQuotes?: boolean}} [options]
 * @returns {string}
 */
export function formatResearchAnswer(content, options = {}) {
  if (typeof content !== 'string' || !content) return content;
  const out = [];
  let inSourceList = false;
  const pushBlock = (line) => {
    if (out.length && out.at(-1) !== '') out.push('');
    out.push(line, '');
  };
  for (const raw of content.split(/\r?\n/u)) {
    const line = raw.trimEnd();
    const section = SECTION.exec(line);
    if (section) {
      inSourceList = Boolean(options.omitSourceList) && section[1].trim() === SOURCE_LIST_HEADING;
      if (!inSourceList) pushBlock(`### ${section[1].trim()}`);
      continue;
    }
    const subsection = SUBSECTION.exec(line);
    if (subsection) {
      pushBlock(`**${subsection[1].trim()}**`);
      continue;
    }
    if (options.omitQuotes && QUOTE.test(line)) continue;
    if (inSourceList) {
      // 資料の行は省く。注記は、箇条書きの印を外して 1 文として残す
      if (SOURCE_LIST_NOTE.test(line)) pushBlock(line.replace(/^-[ 　]+/u, ''));
      continue;
    }
    if (line === '' && out.at(-1) === '') continue;
    out.push(line);
  }
  while (out.length && out.at(-1) === '') out.pop();
  return out.join('\n');
}
