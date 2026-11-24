"""通常モードの応答（POST /rag/query）に足す構造化項目を組み立てる純粋関数。

画面の「いまの前提」の欄に出すため、回答の冒頭の注記文と同じ情報をコードの値で返す。
質問文・検索語・資料名・回答の本文は入れない（応答にもログにも出さない）。

assumptions（pages / clarify / not_found の応答に付ける。先輩チャット・じっくり調査は対象外）::

    {
      "model": {"value": <機種 or None>, "source": "selected" | "question" | "none"},
      "categories": [<資料の種類の安定キー>, ...],
      "notes": [<注記の種類>, ...]
    }

model.value
    絞り込みに使った機種。要求の filters.modelType（画面の機種キー）か、質問から読み取った機種
    （応答の modelFromQuestion と同じ値）。chatlogs の queryFilters.modelType と同じ値の系統。
model.source
    selected  画面の「機種」で選ばれた機種で絞り込んだ
    question  画面では未選択で、質問の文言から 1 機種を読み取って絞り込んだ
    none      機種で絞り込んでいない（法令モードを含む）
categories
    絞り込みに使った資料の種類。filters.category を mode の正規化（spec → 本命カテゴリ）の後に、
    CATEGORY_MAP の安定キー（例: "std"）の配列にしたもの。KB の検索フィルタと同じく、
    知らないキーは除く。表示名（例: 据付基準）への変換は画面が行う。無ければ空の配列。
notes
    回答の冒頭に足す注記の種類（文面は入れない）。値と、もとの注記文:

    model_from_question
        「※質問の文言から機種を {機種} と判断して絞り込みました（画面の「機種」で変更できます）。」
        （question_model.notice()。pages / clarify / not_found のどれでも付く）
    model_unspecified
        「※機種未指定のため、一般資料・取扱機種スコープ内の候補を含みます。
        特定機種の事実としては断定しないでください。」
        （pages で、機種の絞り込みが無く、候補頁があるときだけ付く）

    要求の omitNotices が true のときは、注記文を本文に足さず、この notes だけで伝える。
    notes は omitNotices の有無にかかわらず同じ値になる。

notFound（responseType が not_found のときだけ付ける）::

    {"searched": {"requested": n, "returned": n, "afterFilter": n}, "reason": "..."}

searched
    検索の記録（retrievalTrace.searchAttempts の requested / returned / afterPostFilter）と同じ数。
    略語展開で 2 回検索したときは 2 回分の合計。記録が無い数は None。
reason
    no_results    検索が 1 件も返さなかった（KB 側の絞り込み＝資料の種類・機種で 0 件になった
                  場合も含む。KB 側の絞り込みで消えた件数は記録に無いため区別できない）
    filtered_out  検索は返したが、取扱機種スコープ・機種の照合（法令モードは現行条文の照合）で
                  全部外れた
    weak          絞り込み後に候補は残ったが、スコアが基準未満で根拠にできなかった
"""

MODEL_SOURCE_SELECTED = 'selected'
MODEL_SOURCE_QUESTION = 'question'
MODEL_SOURCE_NONE = 'none'

NOTE_MODEL_FROM_QUESTION = 'model_from_question'
NOTE_MODEL_UNSPECIFIED = 'model_unspecified'
NOTE_VALUES = (NOTE_MODEL_FROM_QUESTION, NOTE_MODEL_UNSPECIFIED)

NOT_FOUND_NO_RESULTS = 'no_results'
NOT_FOUND_FILTERED_OUT = 'filtered_out'
NOT_FOUND_WEAK = 'weak'


def assumption_categories(filters, category_keys) -> list:
    """filters.category を、知っている安定キーだけの配列にする（順序を保ち重複を除く）。"""
    raw = (filters or {}).get('category')
    values = [raw] if isinstance(raw, str) else (raw if isinstance(raw, list) else [])
    known = set(category_keys)
    result = []
    for value in values:
        if isinstance(value, str) and value in known and value not in result:
            result.append(value)
    return result


def build_assumptions(filters, model_from_question, notes, category_keys) -> dict:
    """応答の assumptions を作る。filters は機種の読み取り後（modelType が入った後）の値。"""
    filters = filters or {}
    if model_from_question:
        model = {'value': model_from_question, 'source': MODEL_SOURCE_QUESTION}
    elif filters.get('modelType'):
        model = {'value': filters.get('modelType'), 'source': MODEL_SOURCE_SELECTED}
    else:
        model = {'value': None, 'source': MODEL_SOURCE_NONE}
    return {
        'model': model,
        'categories': assumption_categories(filters, category_keys),
        'notes': [note for note in NOTE_VALUES if note in (notes or [])],
    }


def _sum_count(attempts, key):
    values = [
        attempt.get(key) for attempt in attempts
        if isinstance(attempt.get(key), int) and not isinstance(attempt.get(key), bool)
    ]
    return sum(values) if values else None


def build_not_found(search_attempts, retrieval_results) -> dict:
    """not_found の応答に付ける「探した範囲」。数は検索の記録と同じものを使う。"""
    attempts = [attempt for attempt in (search_attempts or []) if isinstance(attempt, dict)]
    requested = _sum_count(attempts, 'requested')
    returned = _sum_count(attempts, 'returned')
    after_filter = _sum_count(attempts, 'afterPostFilter')
    if returned == 0:
        reason = NOT_FOUND_NO_RESULTS
    elif after_filter == 0:
        reason = NOT_FOUND_FILTERED_OUT
    elif retrieval_results:
        reason = NOT_FOUND_WEAK
    elif returned is None and after_filter is None:
        # 記録が無く結果も空: 検索 0 件か絞り込みで外れたかは分からないので 0 件として扱う
        reason = NOT_FOUND_NO_RESULTS
    else:
        reason = NOT_FOUND_WEAK
    return {
        'searched': {'requested': requested, 'returned': returned, 'afterFilter': after_filter},
        'reason': reason,
    }


PREMISE_HEADING = '【この回答の前提】'
_PREMISE_SOURCE_TEXT = {
    MODEL_SOURCE_QUESTION: '質問の文言から読み取り、この機種で絞り込んで検索した',
    MODEL_SOURCE_SELECTED: '利用者が画面の「機種」で選び、この機種で絞り込んで検索した',
}


def build_premise(assumptions, ui_model_filters, aliases=None, other_models=None) -> str:
    """回答を作る AI に渡す「この回答の前提」の文面。機種で絞り込んでいないときは空文字。

    WHY: 検索は機種で絞り込んでいるのに、回答を作る AI はそれを知らず、「どの機種か未確定」と
    書くことがあった（2026-11-24、共有 dev。画面で AXIEZ-LINKs を選んだ質問で発生）。
    画面の「いまの前提」（assumptions）と同じ値を渡し、画面の表示と AI の理解をそろえる。

    SECURITY: 機種の値は、語彙ファイルにある画面の機種キー（ui_model_filters のキー）のときだけ
    文面に入れる。要求の filters.modelType は利用者が送る文字列なので、知らない値は入れない
    （指示文への差し込みを防ぐ）。質問文・検索語・資料名は入れない。
    aliases は、質問の中にある、その機種の呼び名（question_model.aliases_in_question。
    語彙ファイルの文字列で、質問文そのものではない）。
    other_models は、質問に名前が出てくる機種キー（question_model.mentioned_models）。絞り込んだ機種と
    違うもの（画面で AXIEZ を選び、質問に NEXCUBE と書いた場合など）だけを、別の機種として文面に入れる。
    回答を作る AI が、別の機種の名前まで絞り込んだ機種に読み替えないようにする（2026-11-24 mona の指摘）。
    語彙にある機種キーだけを入れる。
    """
    model = (assumptions or {}).get('model') or {}
    value, source = model.get('value'), model.get('source')
    if source not in _PREMISE_SOURCE_TEXT or not isinstance(value, str):
        return ''
    if value not in (ui_model_filters or {}):
        return ''
    lines = [PREMISE_HEADING, f'機種: {value}（{_PREMISE_SOURCE_TEXT[source]}）']
    targets = [target for target in ui_model_filters.get(value) or () if isinstance(target, str)]
    if targets and targets != [value]:
        lines.append('この機種に含める model_type: ' + ' / '.join(targets))
    names = [alias for alias in aliases or () if isinstance(alias, str) and alias]
    if names:
        quoted = '・'.join(f'「{alias}」' for alias in names[:5])
        lines.append(f'質問の中の {quoted} は、この機種の呼び名（大文字・小文字、全角・半角の違いは同じ呼び名として扱う）')
    others = [
        other for other in other_models or ()
        if isinstance(other, str) and other != value and other in ui_model_filters
    ]
    if others:
        listed = '・'.join(dict.fromkeys(others[:5]))
        lines.append(f'質問には別の機種の名前も出てくる: {listed}（絞り込みには含めていない。この機種に読み替えず、別の機種として扱う）')
    return '\n'.join(lines)
