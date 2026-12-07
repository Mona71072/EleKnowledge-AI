"""質問の文言から機種キーを読み取る（question_model、2026-11-12 itai 決定）。"""
import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('question_model_under_test', ROOT / 'lambda/rag/rag-function/question_model.py')
qm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qm)


@pytest.mark.parametrize('question, expected', [
    ('アクシーズで戸開しない', 'AXIEZ'),
    ('ＡＸＩＥＺ の巻上機', 'AXIEZ'),
    ('アクシーズリンクスの据付', 'AXIEZ-LINKs'),
    ('AXIEZ-LINKs のドア', 'AXIEZ-LINKs'),
    ('AXIEZ LINKs のドア', 'AXIEZ-LINKs'),
    ('リンクスの UCMP', 'AXIEZ-LINKs'),
    ('LINKsでエラー', 'AXIEZ-LINKs'),
    ('ネクスキューブの群管理', 'NEXCUBE'),
    ('Nexcube Limited', 'NEXCUBE'),
    ('MELCITY の照明', 'メルシティ'),
    ('エスカの手すり', 'エスカレーター'),
    ('エスカレーターの手すり', 'エスカレーター'),
])
def test_one_model_is_read(question, expected):
    assert qm.model_from_question(question) == expected


@pytest.mark.parametrize('question', [
    'アクシーズとリンクスの違い',            # two models: do not narrow
    'AXIEZ と NEXCUBE を比べたい',
    'リンクスイッチの交換',                  # part of a katakana word
    'hyperlinks の設定',                     # part of a latin word
    'かごの走行中振動',                       # no model
    '', None, 123,
])
def test_no_single_model(question):
    assert qm.model_from_question(question) is None


def test_mentioned_models_keep_question_order():
    assert qm.mentioned_models('ネクスキューブとアクシーズリンクス') == ['NEXCUBE', 'AXIEZ-LINKs']


def test_notice_names_the_model():
    assert 'AXIEZ' in qm.notice('AXIEZ') and '画面の「機種」' in qm.notice('AXIEZ')


@pytest.mark.parametrize('question, expected', [
    ('リンクスの防火区画貫通部措置の処理方法は？', ['AXIEZ-LINKs']),
    ('アクシーズリンクスの据付', ['AXIEZ-LINKs']),
    ('AXIEZ-LINKs のドア', []),
    ('アクシーズとネクスキューブの違い', ['AXIEZ', 'NEXCUBE']),
    ('エスカの手すり', ['エスカレーター']),
    ('リンクスイッチの交換', []),
    ('', []),
])
def test_missing_model_names_are_the_formal_names_not_already_written(question, expected):
    assert qm.missing_model_names(question) == expected


@pytest.mark.parametrize('question, model, names', [
    # KE-LG は AXIEZ-LINKs の機種略称（2026-11-20 itai 決定）。離脱につながった実際の質問の形
    ('KE-LGの上部固定作業床の組立手順は？', 'AXIEZ-LINKs', ['AXIEZ-LINKs']),
    ('ke-lg のR13はV寸法いくつまで対応可能？', 'AXIEZ-LINKs', ['AXIEZ-LINKs']),
    # 2 機種が出たら絞り込まない（正式名は両方足す）
    ('KE-LG と KM-LD の違い', None, ['AXIEZ-LINKs', 'NEXCUBE']),
    # 別の語の一部は読まない
    ('KE-LGS の件', None, []),
])
def test_ke_lg_is_read_as_axiez_links(question, model, names):
    assert qm.model_from_question(question) == model
    assert qm.missing_model_names(question) == names
