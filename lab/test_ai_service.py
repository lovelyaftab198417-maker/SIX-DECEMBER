import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

os.environ.setdefault("OTEL_TRACES_EXPORTER", "none")

import ai_service
from ai_service import app


class AIServiceTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        self.headers = {"X-Lab-Worker-Token": "b" * 32}

    def test_missing_key_fails_closed(self):
        with patch.dict(os.environ, {"LAB_WORKER_TOKEN": "b" * 32}, clear=True):
            response = self.client.post("/plan", json={"view_count": 1, "mode": "quality"}, headers=self.headers)
        self.assertEqual(response.status_code, 503)

    def test_invalid_controller_action_rejected(self):
        with patch.dict(os.environ, {"LAB_WORKER_TOKEN": "b" * 32}), patch("ai_service._post_openai", return_value={"output": [{"content": [{"type": "output_text", "text": '{"action":"run_shell","reason":"bad"}'}]}]}):
            response = self.client.post("/plan", json={"view_count": 1, "mode": "quality"}, headers=self.headers)
        self.assertEqual(response.status_code, 502)

    def test_generated_image_requires_png(self):
        with patch.dict(os.environ, {"LAB_WORKER_TOKEN": "b" * 32}), patch("ai_service._post_openai", return_value={"data": [{"b64_json": "YQ=="}]}):
            response = self.client.post("/generate-image", json={"prompt": "a blue mug"}, headers=self.headers)
        self.assertEqual(response.status_code, 502)

    def test_worker_token_required(self):
        with patch.dict(os.environ, {"LAB_WORKER_TOKEN": "b" * 32}):
            response = self.client.post("/plan", json={"view_count": 1, "mode": "quality"})
        self.assertEqual(response.status_code, 401)

    def test_mock_boundary_hints_contract(self):
        with patch.dict(os.environ, {"LAB_WORKER_TOKEN": "b" * 32}):
            response = self.client.post(
                "/boundary-hints",
                json={"width": 100, "height": 80, "alpha_bbox": [10, 8, 50, 40]},
                headers=self.headers,
            )
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["mock"])
        self.assertEqual(payload["final_mask_owner"], "local_wasm_step02")
        self.assertEqual(payload["curve"], [[10, 8], [59, 8], [59, 47], [10, 47]])

    def test_mock_boundary_hints_rejects_invalid_bbox(self):
        with patch.dict(os.environ, {"LAB_WORKER_TOKEN": "b" * 32}):
            response = self.client.post(
                "/boundary-hints",
                json={"width": 100, "height": 80, "alpha_bbox": [90, 8, 20, 20]},
                headers=self.headers,
            )
        self.assertEqual(response.status_code, 422)

    def test_provider_span_excludes_prompt_and_credentials(self):
        exporter = InMemorySpanExporter()
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(exporter))

        class FakeResponse:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return None

            def read(self):
                return b'{"ok":true}'

        payload = {"model": "test-model", "input": "private prompt"}
        with (
            patch.object(ai_service, "_tracer", provider.get_tracer("test")),
            patch.dict(os.environ, {"OPENAI_API_KEY": "private-key"}),
            patch("ai_service.request.urlopen", return_value=FakeResponse()),
        ):
            self.assertEqual(ai_service._post_openai("/responses", payload, 1), {"ok": True})

        spans = exporter.get_finished_spans()
        self.assertEqual(len(spans), 1)
        self.assertEqual(spans[0].name, "ai.provider.request")
        self.assertEqual(spans[0].attributes["gen_ai.request.model"], "test-model")
        serialized = str(spans[0].attributes)
        self.assertNotIn("private prompt", serialized)
        self.assertNotIn("private-key", serialized)
        provider.shutdown()


if __name__ == "__main__":
    unittest.main()
