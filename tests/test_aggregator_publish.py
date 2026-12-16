"""Offline tests for automatic aggregator shop-item publishing.

All HTTP calls are replaced by fake request_json callables and state files live in
temporary directories, so these tests never touch the real aggregator or config/.
Coverage: identity normalization, owner-token extraction, catalog filtering, the
50-item batch split, and the daily 06:00 UTC+8 shop-window token reset.
Star-code values in these tests are synthetic test fixtures and do not correspond
to real accounts.
"""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from maapetit.agent.aggregator_publish import (
    AggregatorConnectionError,
    AggregatorPublishError,
    _request_json,
    check_shop_item_catalog,
    ORIGIN,
    extract_owner_entries,
    normalize_identity,
    publish_shop_items,
    shop_window_key,
)

UTC8 = timezone(timedelta(hours=8))


def _ms(year: int, month: int, day: int, hour: int, minute: int = 0) -> int:
    """Convert a UTC+8 wall-clock time to epoch milliseconds for window tests."""
    return int(datetime(year, month, day, hour, minute, tzinfo=UTC8).timestamp() * 1000)


class AggregatorIdentityTests(unittest.TestCase):
    """Tests star code, UID, nickname normalization and validation."""

    def test_normalize_identity_accepts_lowercase_and_optional_fields(self):
        """Normalizes a lowercase star code and trims optional UID/nickname fields."""
        identity = normalize_identity("test-12_34", "123456789", " 昵称 ")
        self.assertEqual(identity["starCode"], "TEST1234")
        self.assertEqual(identity["authorUid"], "123456789")
        self.assertEqual(identity["authorName"], "昵称")

    def test_normalize_identity_rejects_bad_values(self):
        """Rejects missing or invalid star code, UID, and overlong nickname values."""
        with self.assertRaises(AggregatorPublishError):
            normalize_identity("", "", "")
        with self.assertRaises(AggregatorPublishError):
            normalize_identity("12345678", "", "")
        with self.assertRaises(AggregatorPublishError):
            normalize_identity("TEST1234", "12345", "")
        with self.assertRaises(AggregatorPublishError):
            normalize_identity("TEST1234", "", "x" * 16)


class OwnerTokenExtractionTests(unittest.TestCase):
    """Tests extraction of id -> ownerToken pairs from varied response shapes."""

    def test_extracts_nested_entries_and_top_level_fallback(self):
        """Extracts nested item tokens and falls back to the top-level ownerToken."""
        payload = {
            "success": True,
            "ownerToken": "top-token",
            "data": {
                "items": [
                    {"id": "item-a", "ownerToken": "token-a"},
                    {"id": "item-b"},
                ]
            },
        }
        self.assertEqual(
            extract_owner_entries(payload),
            [
                {"id": "item-a", "ownerToken": "token-a"},
                {"id": "item-b", "ownerToken": "top-token"},
            ],
        )

    def test_ignores_invalid_ids_and_duplicate_tokens(self):
        """Drops invalid item ids and keeps the first token for duplicate ids."""
        payload = {
            "success": True,
            "data": {
                "created": [
                    {"id": "ok", "ownerToken": "tok"},
                    {"id": "ok", "ownerToken": "tok2"},
                    {"id": "bad/id", "ownerToken": "tok3"},
                ]
            },
        }
        self.assertEqual(
            extract_owner_entries(payload),
            [{"id": "ok", "ownerToken": "tok"}],
        )


def _fake_request_factory(calls, catalog_valid):
    """Build a fake request_json that serves catalog searches and creates batch items.

    calls records every request for assertions; catalog_valid limits search results;
    created items receive deterministic id/token values in request order.
    """
    counter = {"next": 0}

    def request_json(method, url, body=None):
        calls.append((method, url, body))
        if "/item-catalog/search" in url:
            query = parse_qs(urlsplit(url).query)["q"][0]
            return {
                "success": True,
                "data": {
                    "items": [
                        {"itemName": name}
                        for name in catalog_valid
                        if name == query
                    ]
                },
            }
        if url == f"{ORIGIN}/api/shop/shop/items/batch":
            names = list(body["itemNames"])
            items = []
            for name in names:
                index = counter["next"]
                counter["next"] += 1
                items.append(
                    {
                        "id": f"id-{index}",
                        "itemName": name,
                        "ownerToken": f"token-{index}",
                    }
                )
            return {"success": True, "data": {"items": items}}
        raise AssertionError(f"unexpected request: {method} {url}")

    return request_json


class ShopPublishTests(unittest.TestCase):
    """End-to-end publish flow tests using a temporary publish_state.json file."""

    def test_filters_catalog_and_long_names_and_saves_owner_tokens(self):
        """Filters long/unknown names and persists ownerTokens after publishing."""
        calls = []
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            result = publish_shop_items(
                ["测试商品A", "测试商品B", "超长名称" * 5],
                star_code="test1234",
                author_uid="123456789",
                author_name="昵称",
                state_path=state_path,
                request_json=_fake_request_factory(calls, {"测试商品A"}),
                now_ms=_ms(2026, 12, 15, 13, 22),
            )
            state = json.loads(state_path.read_text(encoding="utf-8"))
        self.assertEqual(result.published_items, ["测试商品A"])
        self.assertIn("测试商品B", result.skipped_items)
        self.assertTrue(any(name.startswith("超长名称") for name in result.skipped_items))
        self.assertEqual(
            result.entries,
            [{"id": "id-0", "ownerToken": "token-0"}],
        )
        batch_calls = [
            call for call in calls if call[1].endswith("/shop/shop/items/batch")
        ]
        self.assertEqual(len(batch_calls), 1)
        body = batch_calls[0][2]
        self.assertEqual(body["starCode"], "TEST1234")
        self.assertEqual(body["authorName"], "昵称")
        self.assertEqual(body["authorUid"], "123456789")
        self.assertEqual(body["itemNames"], ["测试商品A"])
        self.assertTrue(body["authorClientToken"])
        self.assertEqual(
            state["owners"]["shop_items"],
            {
                "windowKey": "2026-12-15",
                "tokens": {"id-0": "token-0"},
            },
        )
        self.assertTrue(state["clientToken"])
        self.assertNotIn("shopItems", state)
        self.assertNotIn("itemNames", json.dumps(state))

    def test_splits_more_than_50_items_into_batches(self):
        """Splits more than 50 valid item names across multiple batch requests."""
        calls = []
        names = [f"商品{i:02d}" for i in range(51)]
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            result = publish_shop_items(
                names,
                star_code="TEST1234",
                catalog_check=False,
                state_path=state_path,
                request_json=_fake_request_factory(calls, set()),
            )
            state = json.loads(state_path.read_text(encoding="utf-8"))
        batches = [
            call[2]
            for call in calls
            if call[1].endswith("/shop/shop/items/batch")
        ]
        self.assertEqual(len(batches), 2)
        self.assertEqual(len(batches[0]["itemNames"]), 50)
        self.assertEqual(batches[1]["itemNames"], [names[-1]])
        self.assertEqual(len(result.published_items), 51)
        self.assertEqual(len(result.entries), 51)
        self.assertEqual(len(state["owners"]["shop_items"]["tokens"]), 51)

    def test_first_batch_failure_aborts_subsequent_batches(self):
        """Stops after the first failed batch instead of retrying later batches."""
        calls = []
        names = [f"商品{i:02d}" for i in range(51)]

        def request_json(method, url, body=None):
            calls.append((method, url, body))
            if url.endswith("/shop/shop/items/batch"):
                raise AggregatorConnectionError("offline")
            raise AssertionError(f"unexpected request: {method} {url}")

        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(AggregatorConnectionError):
                publish_shop_items(
                    names,
                    star_code="TEST1234",
                    catalog_check=False,
                    state_path=Path(tmp) / "state.json",
                    request_json=request_json,
                )
        self.assertEqual(len(calls), 1)

    def test_shop_window_resets_at_06_utc8(self):
        """Computes the shop window key around the 06:00 UTC+8 boundary."""
        self.assertEqual(shop_window_key(_ms(2026, 12, 15, 5, 59)), "2026-12-14")
        self.assertEqual(shop_window_key(_ms(2026, 12, 15, 6, 0)), "2026-12-15")

    def test_discards_owner_tokens_from_previous_shop_window(self):
        """Discards ownerTokens when the persisted window key is outdated."""
        calls = []
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            state_path.write_text(
                json.dumps(
                    {
                        "clientToken": "existing-client-token-1234",
                        "owners": {
                            "shop_items": {
                                "windowKey": "2026-12-14",
                                "tokens": {"old-id": "old-token"},
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            publish_shop_items(
                ["测试商品A"],
                star_code="TEST1234",
                catalog_check=False,
                state_path=state_path,
                request_json=_fake_request_factory(calls, set()),
                now_ms=_ms(2026, 12, 15, 13, 22),
            )
            state = json.loads(state_path.read_text(encoding="utf-8"))
        self.assertEqual(
            state["owners"]["shop_items"],
            {
                "windowKey": "2026-12-15",
                "tokens": {"id-0": "token-0"},
            },
        )
        self.assertEqual(state["clientToken"], "existing-client-token-1234")

    def test_skips_publish_when_no_valid_item_remains(self):
        """Returns skipped items without posting when no valid item remains."""
        calls = []
        with tempfile.TemporaryDirectory() as tmp:
            result = publish_shop_items(
                ["不存在商品"],
                star_code="TEST1234",
                state_path=Path(tmp) / "state.json",
                request_json=_fake_request_factory(calls, set()),
            )
        self.assertEqual(result.published_items, [])
        self.assertEqual(result.skipped_items, ["不存在商品"])
        self.assertFalse(
            any(call[1].endswith("/shop/shop/items/batch") for call in calls)
        )

    def test_network_timeout_is_connection_error(self):
        """A socket timeout is reported as an aggregator connection failure."""
        with patch(
            "maapetit.agent.aggregator_publish.urllib.request.urlopen",
            side_effect=TimeoutError("timed out"),
        ):
            with self.assertRaises(AggregatorConnectionError):
                _request_json("GET", "https://example.com")

    def test_ssl_connection_error_is_connection_error(self):
        """An SSL/OSError interruption is also reported as a connection failure."""
        with patch(
            "maapetit.agent.aggregator_publish.urllib.request.urlopen",
            side_effect=OSError("SSL unexpected EOF"),
        ):
            with self.assertRaises(AggregatorConnectionError):
                _request_json("GET", "https://example.com")
    def test_catalog_business_error_is_not_swallowed(self):
        """An ordinary catalog HTTP/business error propagates for fallback handling."""
        calls = []

        def request_json(method, url, body=None):
            calls.append(url)
            raise AggregatorPublishError("上游返回 HTTP 503")

        with self.assertRaises(AggregatorPublishError):
            check_shop_item_catalog(
                ["测试商品A", "测试商品B"],
                request_json=request_json,
                concurrency=1,
            )
        self.assertEqual(len(calls), 1)

    def test_catalog_connection_error_is_not_swallowed_and_fails_fast(self):
        """A connection failure during catalog lookup propagates and stops queued checks."""
        calls = []

        def request_json(method, url, body=None):
            calls.append(url)
            raise AggregatorConnectionError("timed out")

        with self.assertRaises(AggregatorConnectionError):
            check_shop_item_catalog(
                ["测试商品A", "测试商品B", "测试商品C"],
                request_json=request_json,
                concurrency=1,
            )
        self.assertEqual(len(calls), 1)

    def test_publish_stops_when_task_is_stopped_before_upload(self):
        """Respects the task stop check before beginning the publish request."""
        from maapetit.agent.task_control import TaskStopped

        calls = []
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(TaskStopped):
                publish_shop_items(
                    ["测试商品A"],
                    star_code="TEST1234",
                    catalog_check=False,
                    state_path=Path(tmp) / "state.json",
                    request_json=lambda *args, **kwargs: calls.append(args) or {},
                    stop_check=lambda: True,
                )
        self.assertEqual(calls, [])

if __name__ == "__main__":
    unittest.main()
