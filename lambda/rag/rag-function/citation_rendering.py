"""API の引用（search_result の citations）から、本文に出典表記を組み立てる純粋関数。

通常モードで GENERATION_CITATIONS=on のとき、法令モードで LAW_GENERATION_CITATIONS=on のときだけ使う。
モデルには出典を書かせず、応答の引用（どの区間がどの検索結果に基づくか）から、区間の直後に
「（資料名 p.N）」（法令は「（法令名 条文）」）を足す。
画面の numberCitedNames（frontend/src/lib/citation-links.mjs）がこの形を番号の印に変えるので、
全角の括弧・全角の読点・半角の「p.」の形を変えないこと。

SECURITY: 引用された原文（cited_text / sourceContent）は資料の本文そのものなので、
共通の形に直す段階で捨てる。戻り値・ログ・保存のどこにも入れない。
"""
import re


class CitationResponseError(ValueError):
    """応答のブロックが想定した形でない（呼び出し側は従来の経路でやり直す）。"""


# 区間の末尾から外す空白（全角空白を含む）
_TRAILING_SPACE = ' \t\r\n　'
# 区間のあいだで「隣り合う」とみなす空白（改行は含めない）
_SAME_LINE_SPACE = ' \t　'
_FULL_STOP = '。'
_HEADING = re.compile(r'^[ ]{0,3}#{1,6}(?:[ \t]|$)')
_TABLE_SEPARATOR = re.compile(r'^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$')
_FENCE = re.compile(r'^[ ]{0,3}(?:```|~~~)')
_LINK = re.compile(r'!?\[[^\]\n]*\]\([^)\n]*\)')
_CODE_SPAN = re.compile(r'`[^`\n]*`')
_BOLD = '**'


def _int_or_none(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def _common_citation(result_index, start, end) -> dict:
    return {'result_index': _int_or_none(result_index), 'start': _int_or_none(start),
            'end': _int_or_none(end)}


def blocks_from_converse(content) -> list:
    """Converse の応答 content を共通の形 [{'text', 'citations': [{'result_index','start','end'}]}] に直す。

    text ブロックは引用なし、citationsContent ブロックは searchResultLocation の引用つき。
    検索結果以外を指す引用（文書の位置など）は result_index=None として残し、描画時に捨てる。
    推論ブロックなど、本文でないブロックは読まない。
    """
    if not isinstance(content, list):
        raise CitationResponseError('converse content must be a list')
    blocks = []
    for block in content:
        if not isinstance(block, dict):
            raise CitationResponseError('converse block must be an object')
        if 'citationsContent' in block:
            cited = block['citationsContent']
            if not isinstance(cited, dict) or not isinstance(cited.get('content', []), list):
                raise CitationResponseError('citationsContent has an unexpected shape')
            text = ''.join(
                part.get('text', '') for part in cited.get('content') or []
                if isinstance(part, dict) and isinstance(part.get('text'), str)
            )
            citations = []
            for citation in cited.get('citations') or []:
                location = ((citation or {}).get('location') or {}) if isinstance(citation, dict) else {}
                search = location.get('searchResultLocation') if isinstance(location, dict) else None
                if isinstance(search, dict):
                    citations.append(_common_citation(
                        search.get('searchResultIndex'), search.get('start'), search.get('end')))
                else:
                    citations.append(_common_citation(None, None, None))
            blocks.append({'text': text, 'citations': citations})
        elif isinstance(block.get('text'), str):
            blocks.append({'text': block['text'], 'citations': []})
    return blocks


def blocks_from_invoke(content) -> list:
    """InvokeModel（Anthropic の形）の応答 content を共通の形に直す。

    text ブロックの citations のうち type=search_result_location だけを検索結果の引用として読む。
    """
    if not isinstance(content, list):
        raise CitationResponseError('invoke content must be a list')
    blocks = []
    for block in content:
        if not isinstance(block, dict):
            raise CitationResponseError('invoke block must be an object')
        if block.get('type', 'text') != 'text' or not isinstance(block.get('text'), str):
            continue
        raw_citations = block.get('citations') or []
        if not isinstance(raw_citations, list):
            raise CitationResponseError('citations must be a list')
        citations = []
        for citation in raw_citations:
            if isinstance(citation, dict) and citation.get('type') == 'search_result_location':
                citations.append(_common_citation(
                    citation.get('search_result_index'), citation.get('start_block_index'),
                    citation.get('end_block_index')))
            else:
                citations.append(_common_citation(None, None, None))
        blocks.append({'text': block['text'], 'citations': citations})
    return blocks


def format_reference_label(source: dict) -> str:
    """「資料名 p.N」（ページが無ければ資料名だけ）。資料が label を持てば label をそのまま使う。

    label は法令の「法令名 条文」（例「建築基準法施行令 第百二十九条の四」）。画面が完全一致で
    条文に当てるので、ここで書き換えない。
    """
    label = source.get('label')
    if label:
        return label
    name = source['documentName']
    page = source.get('pageNumber')
    return f'{name} p.{page}' if page is not None else name


def format_source_marker(sources: list) -> str:
    """「（A p.2、B p.4）」。同じ資料・同じページは 1 つにまとめる（順は最初に出た順）。"""
    labels = []
    for source in sources:
        label = format_reference_label(source)
        if label not in labels:
            labels.append(label)
    return '（' + '、'.join(labels) + '）'


def _line_start(text: str, pos: int) -> int:
    return text.rfind('\n', 0, pos) + 1


def _line_end(text: str, pos: int) -> int:
    end = text.find('\n', pos)
    return len(text) if end < 0 else end


def _back_off_space(text: str, pos: int, floor: int = 0) -> int:
    while pos > floor and text[pos - 1] in _TRAILING_SPACE:
        pos -= 1
    return pos


def _without_code_spans(segment: str) -> str:
    return _CODE_SPAN.sub(lambda match: ' ' * len(match.group(0)), segment)


def _inside_fence(text: str, pos: int):
    """pos がコードブロック（```）の中なら、開きの行の先頭位置を返す。外なら None。"""
    opening = None
    offset = 0
    for line in text[:_line_start(text, pos)].split('\n'):
        if _FENCE.match(line):
            opening = None if opening is not None else offset
        offset += len(line) + 1
    if opening is None and _FENCE.match(text[_line_start(text, pos):_line_end(text, pos)]):
        return _line_start(text, pos)
    return opening


def _is_table_row(line: str) -> bool:
    return line.lstrip().startswith('|')


def safe_insert_position(text: str, start: int, end: int):
    """引用の区間 [start, end) の出典表記を置く位置。置けないときは None。

    規則:
    - 末尾の空白・改行の前に置く。末尾が句点なら句点の前に置く。
    - 見出し行では行の内容の末尾。表の区切り行には置かず、見出しの行（1 つ上の行）に置く。
      表の行では最後の「|」の前（セルの中）に置く。
    - コードブロックの中なら、コードブロックの前に置く。インラインコード・リンクの途中なら、その後ろに置く。
    - 太字（**）の途中なら、閉じの ** の後ろに置く（CommonMark は「）**」の直後に文字が続くと
      太字の閉じと認めないため）。区間の末尾が太字の開き ** なら、その前に置く。
    """
    pos = _back_off_space(text, end, start)
    if pos <= start:
        return None
    line_start = _line_start(text, pos)
    # 区間の末尾が太字の開きの ** なら、その前に戻す
    if text[max(line_start, pos - 2):pos] == _BOLD:
        prefix = _without_code_spans(text[line_start:pos])
        if prefix.count(_BOLD) % 2 == 1:
            pos = _back_off_space(text, pos - 2, start)
            if pos <= start:
                return None
    if text[pos - 1] == _FULL_STOP and pos - 1 > start:
        pos -= 1

    fence_start = _inside_fence(text, pos)
    if fence_start is not None:
        pos = _back_off_space(text, fence_start)
        return pos if pos > 0 else None

    line_start = _line_start(text, pos)
    line_end = _line_end(text, pos)
    line = text[line_start:line_end]
    if _HEADING.match(line):
        return line_start + len(line.rstrip(_TRAILING_SPACE))
    if _TABLE_SEPARATOR.match(line) and '|' in line:
        if line_start == 0:
            return None
        pos = line_start - 1
        line_start = _line_start(text, pos)
        line = text[line_start:pos]
    if _is_table_row(line):
        pos = _back_off_space(text, pos, line_start)
        while pos > line_start and text[pos - 1] == '|':
            pos = _back_off_space(text, pos - 1, line_start)
        if pos <= line_start:
            return None
        line_end = _line_end(text, pos)

    # 閉じたインラインコードを消して、なお ` が奇数個残るならコードの途中
    if _without_code_spans(text[line_start:pos]).count('`') % 2 == 1:
        closing = text.find('`', pos, line_end)
        if closing >= 0:
            pos = closing + 1
    for match in _LINK.finditer(text, line_start, line_end):
        if match.start() < pos < match.end():
            pos = match.end()
            break
    prefix = _without_code_spans(text[line_start:pos])
    if prefix.count(_BOLD) % 2 == 1:
        closing = text.find(_BOLD, pos, line_end)
        if closing >= 0:
            pos = closing + len(_BOLD)
    return pos


def _valid_sources(citations: list, sources: list) -> tuple:
    """引用を資料・ページの一覧に直す（範囲外の番号は捨てて数える）。"""
    found = []
    dropped = 0
    for citation in citations:
        index = citation.get('result_index')
        if index is None or index < 0 or index >= len(sources) or not sources[index]:
            dropped += 1
            continue
        source = sources[index]
        if source not in found:
            found.append(source)
    return found, dropped


def _reference_key(source: dict) -> tuple:
    # sourceUri も入れる（同じ名前・同じページでも置き場所の違う資料は別に数える）。
    # label（法令の「法令名 条文」）も入れる（同じ法令の別の条文を 1 つにまとめない）
    return (source['documentName'], source.get('pageNumber'), source.get('sourceUri'),
            source.get('label'))


def render_cited_answer(blocks: list, sources: list) -> dict:
    """共通の形のブロック列と検索結果の一覧から、出典表記つきの本文と引用の一覧を作る。

    sources は result_index の順の一覧で、各要素は {'documentName', 'pageNumber', 'sourceUri'}
    （法令は 'label' も持つ）。出典にしない検索結果の位置は None にする（その引用は捨てて数える）。
    戻り値: {'text', 'references': [{'documentName','pageNumber','sourceUri','citedCount'}],
             'citedSpans', 'droppedCitations'}。引用された原文は持たない。
    """
    text = ''
    spans = []
    dropped = 0
    for block in blocks or []:
        block_text = block.get('text') or ''
        start = len(text)
        text += block_text
        found, block_dropped = _valid_sources(block.get('citations') or [], sources or [])
        dropped += block_dropped
        if found:
            spans.append({'start': start, 'end': len(text), 'sources': found})

    references = []
    reference_keys = []
    counts = {}
    for span in spans:
        for key in dict.fromkeys(_reference_key(source) for source in span['sources']):
            counts[key] = counts.get(key, 0) + 1
            if counts[key] == 1:
                source = next(s for s in span['sources'] if _reference_key(s) == key)
                reference_keys.append(key)
                references.append({
                    'documentName': source['documentName'],
                    'pageNumber': source.get('pageNumber'),
                    'sourceUri': source.get('sourceUri'),
                })
    for key, reference in zip(reference_keys, references):
        reference['citedCount'] = counts[key]

    markers = []
    for span in spans:
        position = safe_insert_position(text, span['start'], span['end'])
        if position is None:
            continue
        labels = [format_reference_label(source) for source in span['sources']]
        markers.append({'position': position, 'sources': span['sources'], 'labels': labels,
                        'start': span['start'], 'end': span['end']})

    # 同じ出典の区間が隣り合う（間が空か、改行でない空白だけ）ときは、最後の区間にだけ置く。
    # 間に引用の無い文をはさむときはまとめない（先の区間の出典が消え、引用の無い文まで
    # 出典つきに見えるため）
    kept = []
    for index, marker in enumerate(markers):
        following = markers[index + 1] if index + 1 < len(markers) else None
        if (following is not None
                and sorted(set(following['labels'])) == sorted(set(marker['labels']))
                and not text[marker['end']:following['start']].strip(_SAME_LINE_SPACE)
                and '\n' not in text[marker['position']:following['position']]):
            continue
        kept.append(marker)

    # 同じ位置に寄った表記は 1 つにまとめる
    merged = []
    for marker in kept:
        if merged and merged[-1]['position'] == marker['position']:
            merged[-1]['sources'] = merged[-1]['sources'] + marker['sources']
        else:
            merged.append(dict(marker))

    rendered = text
    for marker in sorted(merged, key=lambda item: item['position'], reverse=True):
        position = marker['position']
        rendered = rendered[:position] + format_source_marker(marker['sources']) + rendered[position:]

    return {
        'text': rendered,
        'references': references,
        'citedSpans': len(spans),
        'droppedCitations': dropped,
    }
