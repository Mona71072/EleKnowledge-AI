"""写しが無いときに registry / 台帳を上書きせず、分かる形で止まることの確認。

実際の knowledge/ は読み書きしない。パスは全て tmp_path に差し替える。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts" / "knowledge"


def _load(name: str):
    spec = importlib.util.spec_from_file_location(f"{name}_guard_test", SCRIPTS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def registry_paths(tmp_path, monkeypatch):
    mod = _load("build_registry")
    paths = {
        "DRAFTS": tmp_path / "knowledge" / "drafts",
        "CARDS": tmp_path / "knowledge" / "cards",
        "SNAP_ONENOTE": tmp_path / "knowledge" / "source-snapshots" / "onenote",
        "REGISTRY": tmp_path / "knowledge" / "registry",
        "REPAIR_MANIFEST": tmp_path / "knowledge" / "queues" / "repair" / "MANIFEST.md",
    }
    for name, value in paths.items():
        monkeypatch.setattr(mod, name, value)
    monkeypatch.setattr(mod, "ROOT", tmp_path)
    return mod, paths


@pytest.fixture
def ledger_paths(tmp_path, monkeypatch):
    mod = _load("build_reconcile_ledger")
    snapshots = tmp_path / "knowledge" / "source-snapshots"
    paths = {
        "DRAFTS": tmp_path / "knowledge" / "drafts",
        "LISTS_SNAPSHOT": snapshots / "list.md",
        "ONENOTE_DIR": snapshots / "onenote",
        "OUT_DIR": snapshots,
    }
    for name, value in paths.items():
        monkeypatch.setattr(mod, name, value)
    monkeypatch.setattr(mod, "ROOT", tmp_path)
    return mod, paths


def _assert_stopped(capsys, exc_info, message_part: str) -> None:
    assert exc_info.value.code == 1
    assert message_part in capsys.readouterr().err


def test_registry_stops_when_drafts_dir_missing(registry_paths, capsys):
    mod, paths = registry_paths
    paths["SNAP_ONENOTE"].mkdir(parents=True)
    (paths["SNAP_ONENOTE"] / "onenote-1.md").write_text("---\nonenote_id: abc\n---\n", encoding="utf-8")

    with pytest.raises(SystemExit) as exc_info:
        mod.main()

    _assert_stopped(capsys, exc_info, "見つかりません")
    assert not (paths["REGISTRY"] / "list-item-to-record.jsonl").exists()


def test_registry_stops_when_snapshot_dir_missing(registry_paths, capsys):
    mod, paths = registry_paths
    paths["DRAFTS"].mkdir(parents=True)
    (paths["DRAFTS"] / "a.md").write_text("---\nrecord_id: r1\n---\n", encoding="utf-8")

    with pytest.raises(SystemExit) as exc_info:
        mod.main()

    _assert_stopped(capsys, exc_info, "source-snapshots/onenote")
    assert not (paths["REGISTRY"] / "list-item-to-record.jsonl").exists()
    assert not (paths["REGISTRY"] / "onenote-id-index.json").exists()


def test_registry_stops_when_inputs_have_zero_files(registry_paths, capsys):
    mod, paths = registry_paths
    paths["DRAFTS"].mkdir(parents=True)
    (paths["DRAFTS"] / "IMPORT-SCOPE.md").write_text("x", encoding="utf-8")
    paths["SNAP_ONENOTE"].mkdir(parents=True)

    with pytest.raises(SystemExit) as exc_info:
        mod.main()

    _assert_stopped(capsys, exc_info, "入力ファイルがありません")
    assert not (paths["REGISTRY"] / "list-item-to-record.jsonl").exists()


def test_registry_runs_when_inputs_present(registry_paths):
    mod, paths = registry_paths
    paths["DRAFTS"].mkdir(parents=True)
    (paths["DRAFTS"] / "a.md").write_text("---\nrecord_id: r1\n---\n", encoding="utf-8")
    paths["SNAP_ONENOTE"].mkdir(parents=True)
    (paths["SNAP_ONENOTE"] / "onenote-1.md").write_text("---\nonenote_id: abc\n---\n", encoding="utf-8")

    mod.main()

    assert (paths["REGISTRY"] / "list-item-to-record.jsonl").exists()


def test_ledger_stops_when_lists_snapshot_missing(ledger_paths, capsys):
    mod, paths = ledger_paths
    paths["DRAFTS"].mkdir(parents=True)
    (paths["DRAFTS"] / "a.md").write_text("---\nrecord_id: r1\n---\n", encoding="utf-8")
    paths["ONENOTE_DIR"].mkdir(parents=True)
    (paths["ONENOTE_DIR"] / "onenote-1.md").write_text("---\nonenote_id: abc\n---\n", encoding="utf-8")

    with pytest.raises(SystemExit) as exc_info:
        mod.main()

    _assert_stopped(capsys, exc_info, "見つかりません")
    assert not (paths["OUT_DIR"] / "reconcile-summary.json").exists()
    assert not (paths["OUT_DIR"] / "RECONCILE.md").exists()


def test_ledger_stops_when_onenote_dir_missing(ledger_paths, capsys):
    mod, paths = ledger_paths
    paths["DRAFTS"].mkdir(parents=True)
    (paths["DRAFTS"] / "a.md").write_text("---\nrecord_id: r1\n---\n", encoding="utf-8")
    paths["LISTS_SNAPSHOT"].parent.mkdir(parents=True, exist_ok=True)
    paths["LISTS_SNAPSHOT"].write_text("## Lists item ID 1: t\n", encoding="utf-8")

    with pytest.raises(SystemExit) as exc_info:
        mod.main()

    _assert_stopped(capsys, exc_info, "onenote")
    assert not (paths["OUT_DIR"] / "reconcile-summary.json").exists()


def test_ledger_stops_when_drafts_dir_missing(ledger_paths, capsys):
    mod, paths = ledger_paths
    paths["LISTS_SNAPSHOT"].parent.mkdir(parents=True, exist_ok=True)
    paths["LISTS_SNAPSHOT"].write_text("## Lists item ID 1: t\n", encoding="utf-8")
    paths["ONENOTE_DIR"].mkdir(parents=True)
    (paths["ONENOTE_DIR"] / "onenote-1.md").write_text("---\nonenote_id: abc\n---\n", encoding="utf-8")

    with pytest.raises(SystemExit) as exc_info:
        mod.main()

    _assert_stopped(capsys, exc_info, "見つかりません")
    assert not (paths["OUT_DIR"] / "reconcile-summary.json").exists()
