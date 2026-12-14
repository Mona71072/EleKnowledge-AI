"""Unit tests for KB document_number resolution."""

from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "resolve_kb_refs",
    ROOT / "scripts" / "knowledge" / "resolve_kb_refs.py",
)
mod = importlib.util.module_from_spec(spec)
assert spec.loader
spec.loader.exec_module(mod)


def test_normalize_ref():
    assert mod.normalize_ref("S-EL・323") == "S-EL-323"


def test_resolve_exact_ti():
    entries = [
        mod.IndexEntry("TI-1335.pdf", "TI-1335", "テクニカルインフォメーション", "AXIEZ-LINKs", "2026-08-26")
    ]
    r = mod.resolve_one("TI-1335", entries)
    assert r["kb_verify_status"] == "catalog_matched"
    assert r["kb_filename"] == "TI-1335.pdf"


def test_resolve_not_in_catalog():
    entries = [
        mod.IndexEntry("TI-1335.pdf", "TI-1335", "C資料", None, "2026-08-26"),
    ]
    r = mod.resolve_one("C-6-R56.1", entries)
    assert r["kb_verify_status"] == "not_in_catalog"


def test_resolution_prefers_exact_then_japanese_bilingual_english_and_injects_date():
    rows = ["TI-1-E.pdf", "TI-1-B-C.pdf", "TI-1-J-G.pdf", "TI-1.pdf"]
    assert mod.resolve_one("TI-1", rows, resolved_at="2026-11-16")["kb_filename"] == "TI-1.pdf"
    rows.remove("TI-1.pdf")
    resolved = mod.resolve_one("TI-1", rows, resolved_at="2026-11-16")
    assert resolved["kb_filename"] == "TI-1-J-G.pdf"
    assert resolved["match_kind"] == "version_suffix"
    assert resolved["kb_resolved_at"] == "2026-11-16"
    bilingual = mod.resolve_one("TI-1", ["TI-1-E.pdf", "TI-1-B-C.pdf"])
    assert bilingual["kb_filename"] == "TI-1-B-C.pdf"


def test_resolution_handles_underscore_and_unknown_suffix_conservatively():
    assert mod.resolve_one("YE402B209", ["YE402B209_B.pdf"])['kb_filename'] == "YE402B209_B.pdf"
    assert mod.resolve_one("S-EL-323", ["S-EL-323-_.pdf"])['kb_filename'] == "S-EL-323-_.pdf"
    unknown = mod.resolve_one("TI-1", ["TI-1_X.pdf"])
    assert unknown["kb_verify_status"] == "catalog_ambiguous"
    assert unknown["kb_filename"] is None


def test_prefix_candidates_are_never_auto_selected_and_dedupe_equal_names():
    result = mod.resolve_one("C-7-C3300.1", ["C-7-C3300.1700.pdf"])
    assert result["kb_verify_status"] == "catalog_ambiguous"
    assert result["candidates"] == ["C-7-C3300.1700.pdf"]
    tied = mod.resolve_one("TI-1", ["TI-1-J-A.pdf", "TI-1-J-B.pdf"])
    assert tied["kb_verify_status"] == "catalog_ambiguous"
    assert tied["match_kind"] == "version_suffix"


def test_empty_list_is_not_a_not_found_result():
    import pytest
    with pytest.raises(ValueError):
        mod.resolve_one("TI-1", [])


def test_legacy_index_output_is_explicitly_static_not_current_presence_proof():
    entry = mod.IndexEntry("TI-1.pdf", "TI-1", "TI", None, "2026-08-26")
    result = mod.resolve_one("TI-1", [entry], resolved_at="2026-11-16")
    assert result["source_type"] == "static_snapshot"
    assert result["catalog_as_of"] == "2026-08-26"
    assert result["current_presence_proven"] is False


def test_duplicate_metadata_filenames_remain_ambiguous():
    result = mod.resolve_one("TI-1", ["TI-1.pdf", "TI-1.pdf"])
    assert result["kb_verify_status"] == "catalog_ambiguous"
    assert result["kb_filename"] is None


def test_s3_metadata_listing_follows_pages_and_requires_complete_metadata():
    import io
    import json
    import pytest

    class FakeS3:
        def __init__(self, pages, objects):
            self.pages, self.objects, self.calls = pages, objects, []
        def list_objects_v2(self, **kwargs):
            self.calls.append(kwargs)
            return self.pages.pop(0)
        def get_object(self, **kwargs):
            return {"Body": io.BytesIO(self.objects[kwargs["Key"]])}

    s3 = FakeS3([
        {"Contents": [{"Key": "ds/a.metadata.json"}], "IsTruncated": True, "NextContinuationToken": "next"},
        {"Contents": [{"Key": "ds/b.metadata.json"}], "IsTruncated": False},
    ], {
        "ds/a.metadata.json": json.dumps({"metadataAttributes": {"filename": "A.pdf"}}).encode(),
        "ds/b.metadata.json": json.dumps({"metadataAttributes": {"filename": "B.pdf"}}).encode(),
    })
    result = mod.fetch_s3_kb_filenames(s3, bucket="synthetic", prefix="ds/", fetched_at="2026-11-16T00:00:00Z")
    assert result["complete"] is True
    assert result["filenames"] == ["A.pdf", "B.pdf"]
    assert result["count"] == 2 and result["prefix"] == "ds/"
    assert result["fetched_at"] == "2026-11-16T00:00:00Z"
    assert s3.calls[1]["ContinuationToken"] == "next"

    for pages, objects in [
        ([{"Contents": [], "IsTruncated": False}], {}),
        ([{"Contents": [{"Key": "ds/a.metadata.json"}], "IsTruncated": False}], {"ds/a.metadata.json": b"{"}),
        ([{"Contents": [{"Key": "ds/a.metadata.json"}], "IsTruncated": False}], {"ds/a.metadata.json": b'{"other":"x"}'}),
        ([{"Contents": [{"Key": "ds/a.metadata.json"}], "IsTruncated": True}], {}),
        ([{"Contents": [{"Key": "ds/a.metadata.json"}], "IsTruncated": False}], {}),
        ([{"IsTruncated": False}], {}),
    ]:
        with pytest.raises(mod.IncompleteKbListingError):
            mod.fetch_s3_kb_filenames(FakeS3(pages, objects), bucket="synthetic", prefix="ds/")


def test_publication_validator_and_report_mode_cover_contract_states():
    import pytest
    good = [{"ref_type": "kb_document", "kb_verify_status": "catalog_matched", "kb_filename": "A.pdf"},
            {"ref_type": "kb_document", "kb_verify_status": "not_in_catalog", "kb_filename": ""}]
    assert mod.validate_publication_refs(good) is True
    for state, filename in [("pending", ""), ("catalog_ambiguous", ""),
                            ("catalog_matched", ""), ("content_reviewed", ""),
                            ("not_in_catalog", "A.pdf"), ("filename_in_catalog", "A.pdf"),
                            ("not_reviewed", "")]:
        bad = [{"ref_type": "kb_document", "kb_verify_status": state, "kb_filename": filename}]
        with pytest.raises(ValueError):
            mod.validate_publication_refs(bad)
        assert mod.audit_publication_refs([{"knowledge_id": "SYNTH", "source_refs": bad}])
    assert mod.validate_publication_refs([{"ref_type": "kb_document", "kb_verify_status": "pending"}], draft=True)


def test_publication_validator_rejects_non_string_not_in_catalog_filename():
    import pytest
    for filename in (0, False):
        with pytest.raises(ValueError, match="kb_filename must be a string"):
            mod.validate_publication_refs([{
                "ref_type": "kb_document",
                "kb_verify_status": "not_in_catalog",
                "kb_filename": filename,
            }])


def test_versioned_ref_with_edition_letter_resolves_to_single_version_file():
    result = mod.resolve_one("C-18-D60.1-J", ["C-18-D60.1-J-G.pdf"], resolved_at="2026-11-16")
    assert result["kb_verify_status"] == "catalog_matched"
    assert result["kb_filename"] == "C-18-D60.1-J-G.pdf"
    assert result["match_kind"] == "version_suffix"


def test_versioned_ref_rejects_non_version_suffix_after_edition_letter():
    result = mod.resolve_one("C-8-S438.1-J", ["C-8-S438.1-J-K20.pdf"])
    assert result["kb_verify_status"] == "catalog_ambiguous"
    assert result["kb_filename"] is None


def test_s3_listing_keeps_same_filename_from_different_keys_as_ambiguous():
    import io
    import json

    class FakeS3:
        def list_objects_v2(self, **kwargs):
            return {"Contents": [{"Key": "ds/a/X.metadata.json"}, {"Key": "ds/b/X.metadata.json"}], "IsTruncated": False}

        def get_object(self, **kwargs):
            body = json.dumps({"metadataAttributes": {"filename": "X.pdf"}}).encode()
            return {"Body": io.BytesIO(body)}

    result = mod.fetch_s3_kb_filenames(FakeS3(), bucket="synthetic", prefix="ds/", fetched_at="2026-11-16T00:00:00Z")
    assert result["count"] == 2
    assert result["filenames"] == ["X.pdf", "X.pdf"]
    resolved = mod.resolve_one("X", result["filenames"], resolved_at="2026-11-16")
    assert resolved["kb_verify_status"] == "catalog_ambiguous"
    assert resolved["kb_filename"] is None


def test_edition_tail_variant_treats_any_trailing_letter_as_same_priority_in_both_orders():
    for files in (["C-18-D60.1-J-G.pdf", "C-18-D60.1-J-B.pdf"], ["C-18-D60.1-J-B.pdf", "C-18-D60.1-J-G.pdf"]):
        result = mod.resolve_one("C-18-D60.1-J", files, resolved_at="2026-11-16")
        assert result["kb_verify_status"] == "catalog_ambiguous"
        assert result["kb_filename"] is None
        assert result["candidates"] == ["C-18-D60.1-J-B.pdf", "C-18-D60.1-J-G.pdf"]


def test_edition_tail_variant_with_b_or_e_tail_also_ties_single_trailing_letters():
    for ref, files in (
        ("C-18-D60.1-B", ["C-18-D60.1-B-G.pdf", "C-18-D60.1-B-E.pdf"]),
        ("C-18-D60.1-E", ["C-18-D60.1-E-G.pdf", "C-18-D60.1-E-J.pdf"]),
    ):
        result = mod.resolve_one(ref, files)
        assert result["kb_verify_status"] == "catalog_ambiguous", ref
        assert result["kb_filename"] is None


def test_candidate_keys_stay_aligned_with_candidates_for_same_filename_at_different_keys():
    entries = [
        {"filename": "C-18.pdf", "s3_key": "folderB/C-18.metadata.json"},
        {"filename": "C-18.pdf", "s3_key": "folderA/C-18.metadata.json"},
    ]
    result = mod.resolve_one("C-18", entries, resolved_at="2026-11-16")
    assert result["kb_verify_status"] == "catalog_ambiguous"
    assert result["candidates"] == ["C-18.pdf", "C-18.pdf"]
    assert result["candidate_keys"] == ["folderA/C-18.metadata.json", "folderB/C-18.metadata.json"]


def test_candidate_keys_are_absent_from_legacy_string_entries_as_none():
    result = mod.resolve_one("TI-1", ["TI-1-J-A.pdf", "TI-1-J-B.pdf"])
    assert result["candidates"] == ["TI-1-J-A.pdf", "TI-1-J-B.pdf"]
    assert result["candidate_keys"] == [None, None]


def test_prefix_candidates_keep_one_entry_per_filename_and_key():
    entries = [
        {"filename": "C-7-C3300.1700.pdf", "s3_key": "a/x.metadata.json"},
        {"filename": "C-7-C3300.1700.pdf", "s3_key": "b/x.metadata.json"},
        {"filename": "C-7-C3300.1700.pdf", "s3_key": "b/x.metadata.json"},
    ]
    result = mod.resolve_one("C-7-C3300.1", entries)
    assert result["match_kind"] == "prefix"
    assert result["candidates"] == ["C-7-C3300.1700.pdf", "C-7-C3300.1700.pdf"]
    assert result["candidate_keys"] == ["a/x.metadata.json", "b/x.metadata.json"]


def test_s3_listing_exposes_key_per_filename_for_candidate_keys():
    import io
    import json

    class FakeS3:
        def list_objects_v2(self, **kwargs):
            return {"Contents": [{"Key": "ds/folderB/C-18.metadata.json"}, {"Key": "ds/folderA/C-18.metadata.json"}],
                    "IsTruncated": False}

        def get_object(self, **kwargs):
            body = json.dumps({"metadataAttributes": {"filename": "C-18.pdf"}}).encode()
            return {"Body": io.BytesIO(body)}

    result = mod.fetch_s3_kb_filenames(FakeS3(), bucket="synthetic", prefix="ds/", fetched_at="2026-11-16T00:00:00Z")
    assert result["filenames"] == ["C-18.pdf", "C-18.pdf"]
    assert result["entries"] == [
        {"filename": "C-18.pdf", "s3_key": "ds/folderA/C-18.metadata.json"},
        {"filename": "C-18.pdf", "s3_key": "ds/folderB/C-18.metadata.json"},
    ]
    resolved = mod.resolve_one("C-18", result["entries"], resolved_at="2026-11-16")
    assert resolved["candidate_keys"] == [e["s3_key"] for e in result["entries"]]


def test_candidate_label_adds_key_only_when_file_name_is_shared():
    shared = {"candidates": ["C-18.pdf", "C-18.pdf"],
              "candidate_keys": ["folderA/C-18.pdf", "folderB/C-18.pdf"]}
    assert mod.candidate_label(shared) == "候補: C-18.pdf（key: folderA/C-18.pdf）, C-18.pdf（key: folderB/C-18.pdf）"
    unique = {"candidates": ["C-18.pdf", "C-19.pdf"], "candidate_keys": ["folderA/C-18.pdf", "folderB/C-19.pdf"]}
    assert mod.candidate_label(unique) == "候補: C-18.pdf, C-19.pdf"
    no_keys = {"candidates": ["C-18.pdf", "C-18.pdf"], "candidate_keys": [None, None]}
    assert mod.candidate_label(no_keys) == "候補: C-18.pdf, C-18.pdf"
    single = {"kb_filename": "C-18.pdf", "candidates": ["C-18.pdf"]}
    assert mod.candidate_label(single) == "C-18.pdf"
    assert mod.candidate_label({"candidates": []}) == "—"
