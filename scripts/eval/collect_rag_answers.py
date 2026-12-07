"""通常モードの回答を、検証用の RAG Lambda から集める（出典の形の検査用）。

質問の一覧（JSONL）を 1 件ずつ Lambda に直接渡し、応答の本体を 1 件 1 ファイルで保存する。
集めた回答は `frontend/scripts/citation-format-check.mjs` で検査する。

注意:
- **検証用の環境（関数名が `-itai` で終わるもの）だけを対象にする。** API Gateway を通さずに
  Lambda を直接呼び、試験用の利用者（`--user-id`）のクレームを付ける。利用者が使う環境で
  これを行うと、試験の質問が利用状況の集計に混ざる。
- 呼ぶたびに KB の検索とモデルの呼び出しが走り（費用がかかる）、試験用の利用者の履歴が
  検証用の chatlogs に残る（TTL で消える）。
- 回答には資料の内容が入る。**出力先は Git 管理外に置く**（リポジトリの中を指定すると止まる。
  `.eval-real-questions/` と `.private-knowhow/` は .gitignore 済みなので可）。

使い方:
    python scripts/eval/collect_rag_answers.py \
        --function-name rag-itai --profile <AWS プロファイル> --region ap-northeast-1 \
        --questions scripts/eval/citation_format_questions.jsonl --out <Git 管理外のフォルダ>
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
IGNORED_DIRS = ('.eval-real-questions', '.private-knowhow')
DEFAULT_USER_ID = 'eval-citation-format'


def load_questions(path: Path) -> list[dict]:
    """JSONL の質問を読む。各行は {"id", "kind", "question", "filters"?}。"""
    questions = []
    for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), start=1):
        if not line.strip():
            continue
        item = json.loads(line)
        if not item.get('id') or not item.get('question'):
            raise ValueError(f'{path.name}:{number}: id と question が必要です')
        questions.append(item)
    ids = [item['id'] for item in questions]
    if len(ids) != len(set(ids)):
        raise ValueError('質問の id が重複しています')
    return questions


def is_safe_output_dir(out_dir: Path) -> bool:
    """出力先がリポジトリの外か、.gitignore 済みのフォルダの中なら True。"""
    resolved = out_dir.resolve()
    try:
        relative = resolved.relative_to(REPO_ROOT)
    except ValueError:
        return True
    return bool(relative.parts) and relative.parts[0] in IGNORED_DIRS


def build_event(question: dict, user_id: str) -> dict:
    """API Gateway（Cognito オーソライザー）経由と同じ形のイベントを作る。"""
    body = {'query': question['question'], 'mode': 'normal', 'filters': question.get('filters') or {}}
    for key in ('omitNotices',):
        if key in question:
            body[key] = question[key]
    return {
        'httpMethod': 'POST',
        'path': '/rag/query',
        'requestContext': {'authorizer': {'claims': {'sub': user_id}}},
        'body': json.dumps(body, ensure_ascii=False),
    }


def parse_response(payload: bytes) -> tuple[int, dict]:
    """Lambda の戻り値（プロキシ統合の形）から、ステータスと応答の本体を取り出す。"""
    outer = json.loads(payload)
    body = outer.get('body')
    return int(outer.get('statusCode') or 0), (json.loads(body) if isinstance(body, str) else (body or {}))


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--function-name', required=True)
    parser.add_argument('--profile')
    parser.add_argument('--region', default='ap-northeast-1')
    parser.add_argument('--questions', type=Path, default=Path(__file__).with_name('citation_format_questions.jsonl'))
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--user-id', default=DEFAULT_USER_ID)
    parser.add_argument('--limit', type=int, help='先頭から何問だけ集めるか（試し用）')
    parser.add_argument('--allow-non-itai', action='store_true',
                        help='関数名が -itai で終わらない環境を対象にする（利用状況の集計に混ざる。通常は使わない）')
    args = parser.parse_args(argv)

    if not args.function_name.endswith('-itai') and not args.allow_non_itai:
        print('検証用の環境（関数名が -itai で終わるもの）だけを対象にします。', file=sys.stderr)
        return 2
    if not is_safe_output_dir(args.out):
        print('出力先がリポジトリの中です。Git 管理外のフォルダを指定してください。', file=sys.stderr)
        return 2

    import boto3  # 引数の検査で止まるときに AWS へ触れないよう、ここで読み込む
    from botocore.config import Config

    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    client = session.client('lambda', config=Config(read_timeout=180, retries={'max_attempts': 1}))
    questions = load_questions(args.questions)
    if args.limit:
        questions = questions[:args.limit]
    args.out.mkdir(parents=True, exist_ok=True)

    failures = 0
    for question in questions:
        started = time.perf_counter()
        response = client.invoke(FunctionName=args.function_name,
                                 Payload=json.dumps(build_event(question, args.user_id)).encode('utf-8'))
        status, answer = parse_response(response['Payload'].read())
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        if response.get('FunctionError') or status != 200:
            failures += 1
        record = {'id': question['id'], 'kind': question.get('kind', ''), 'question': question['question'],
                  'statusCode': status, 'elapsedMs': elapsed_ms, 'answer': answer}
        (args.out / f"{question['id']}.json").write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding='utf-8')
        # 画面には件数と種類だけを出す（質問文・回答は出さない）
        print(f"{question['id']}\t{status}\t{answer.get('responseType', '-')}\t{elapsed_ms}ms")
    print(f'集めた件数 {len(questions)}、失敗 {failures}。出力先: {args.out}')
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
