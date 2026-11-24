// 会話のメッセージを時刻順に並べる（純粋関数）。
// 履歴 API は行の ID 順で返す。じっくりの回答の 2026-11-14 より前の ID（research-<jobId>）は時刻順に並ばないため、
// 画面で時刻順に並べ直す（docs/api/rag-research.md F21）。時刻が同じ・無い行は元の順を保つ。

/** timestamp（ISO 文字列）の昇順。並べ替えは安定。 */
export function sortMessagesByTime(messages) {
  return (messages || [])
    .map((message, index) => ({ message, index, time: Date.parse(message && message.timestamp) }))
    .sort((a, b) => {
      const aTime = Number.isNaN(a.time) ? null : a.time;
      const bTime = Number.isNaN(b.time) ? null : b.time;
      if (aTime === null || bTime === null || aTime === bTime) return a.index - b.index;
      return aTime - bTime;
    })
    .map(({ message }) => message);
}
