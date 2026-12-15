from __future__ import annotations

import asyncio
import random
import unittest
from unittest.mock import patch

from maapetit.agent.coastal_ai import FISH_MODEL_PATH, _model_id_from_path
import maapetit.agent.model_metrics as model_metrics
from maapetit.agent.model_metrics import (
    SAMPLE_CAP,
    ModelMetrics,
    current_model_metrics_scope,
    format_model_metrics,
    model_metrics_scope,
    run_with_metrics,
)


class TestModelMetrics(unittest.TestCase):
    @staticmethod
    def _start(metrics: ModelMetrics, model_id: str = "fish/fish_det", backend: str = "ort:cpu"):
        attempt = metrics.begin(model_id, backend)
        assert attempt is not None
        return attempt

    def test_attempt_statuses_are_exact(self) -> None:
        metrics = ModelMetrics(rng=random.Random(1))
        self._start(metrics).finish("success")
        self._start(metrics).finish("error")
        self._start(metrics).finish("cancelled")
        state = metrics.snapshot()[("fish/fish_det", "ort:cpu")]
        self.assertEqual(state["attempts"], 3)
        self.assertEqual(state["success"], 1)
        self.assertEqual(state["errors"], 1)
        self.assertEqual(state["cancelled"], 1)
        self.assertEqual(state["abandoned"], 0)
        self.assertEqual(
            state["attempts"],
            state["success"] + state["errors"] + state["cancelled"] + state["abandoned"],
        )

    def test_close_marks_inflight_abandoned_and_ignores_late_finish(self) -> None:
        metrics = ModelMetrics(rng=random.Random(1))
        attempt = self._start(metrics)
        metrics.close()
        attempt.finish("success")
        state = metrics.snapshot()[("fish/fish_det", "ort:cpu")]
        self.assertEqual(state["attempts"], 1)
        self.assertEqual(state["success"], 0)
        self.assertEqual(state["abandoned"], 1)

    def test_samples_are_bounded_and_p95_reported_as_estimated(self) -> None:
        metrics = ModelMetrics(rng=random.Random(1))
        for _ in range(SAMPLE_CAP + 3):
            self._start(metrics).finish("success")
        state = metrics.snapshot()[("fish/fish_det", "ort:cpu")]
        self.assertEqual(state["success"], SAMPLE_CAP + 3)
        self.assertEqual(state["sample_n"], SAMPLE_CAP)
        self.assertTrue(state["estimated"])

    def test_format_skips_percentiles_when_all_failed(self) -> None:
        metrics = ModelMetrics(rng=random.Random(1))
        self._start(metrics).finish("error")
        text = format_model_metrics(metrics.snapshot(), action="test")
        self.assertIn("attempts=1", text)
        self.assertIn("errors=1", text)
        self.assertNotIn("p50=", text)

    def test_nested_scope_reuses_parent(self) -> None:
        with model_metrics_scope() as outer:
            with model_metrics_scope() as inner:
                self.assertIs(inner, outer)
            self.assertIs(current_model_metrics_scope(), outer)
        self.assertIsNone(current_model_metrics_scope())

    def test_run_with_metrics_records_success_and_cancel(self) -> None:
        def cancelled() -> None:
            raise asyncio.CancelledError()

        with model_metrics_scope() as scope:
            self.assertEqual(run_with_metrics("ocr/rec", "ort:cpu", lambda: 7), 7)
            with self.assertRaises(asyncio.CancelledError):
                run_with_metrics("ocr/rec", "ort:cpu", cancelled)
        state = scope.snapshot()[("ocr/rec", "ort:cpu")]
        self.assertEqual(state["success"], 1)
        self.assertEqual(state["cancelled"], 1)

    def test_disabled_statistics_do_not_create_attempts(self) -> None:
        with patch.object(model_metrics, "_ENABLED", False):
            with model_metrics_scope() as scope:
                self.assertEqual(run_with_metrics("ocr/rec", "ort:cpu", lambda: 7), 7)
                self.assertEqual(scope.snapshot(), {})

    def test_unattributed_bucket_cap_evicts_oldest(self) -> None:
        metrics = ModelMetrics(rng=random.Random(1), max_buckets=3)
        for index in range(4):
            self._start(metrics, f"model/{index}").finish("success")
        snapshot = metrics.snapshot()
        self.assertEqual(len(snapshot), 3)
        self.assertNotIn(("model/0", "ort:cpu"), snapshot)
        self.assertIn(("model/3", "ort:cpu"), snapshot)

    def test_cold_attempt_is_marked_without_changing_result(self) -> None:
        with model_metrics_scope() as scope:
            self.assertEqual(
                run_with_metrics("ocr/rec", "ort:cpu", lambda: 9, cold=True),
                9,
            )
        state = scope.snapshot()[("ocr/rec", "ort:cpu")]
        self.assertEqual(state["cold"], 1)
        self.assertEqual(state["success"], 1)

    def test_model_id_comes_from_model_relative_path(self) -> None:
        self.assertEqual(_model_id_from_path(FISH_MODEL_PATH), "fish/fish_det")


if __name__ == "__main__":
    unittest.main()
