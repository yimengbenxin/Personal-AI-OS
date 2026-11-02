"""Installed OCR choices are frozen per task, before any phone lease."""
import asyncio
import io
from pathlib import Path
import tempfile
import types
import unittest
from unittest import mock

from PIL import Image
import executor_models
import payment_guard
from model_settings_fixture import no_wire_transports


def snapshot(name="first.onnx", revision=1):
    return {"environment_id": "fixture", "profile": "executor", "revision": revision,
            "ocr": {part: {"provider": {"wire_protocol": "local_onnx"}, "model_id": name}
                    for part in ("det", "cls", "rec")}}


@mock.patch("server._model_transports", new=no_wire_transports)
class OCRSettings(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.home = self.enterContext(tempfile.TemporaryDirectory())
        self.models = Path(self.home) / "models"
        self.models.mkdir()
        for name in ("first.onnx", "second.onnx"):
            (self.models / name).write_bytes(b"fixture")
        def engine(*, params):
            name = Path(params["Rec.model_path"]).name
            return lambda image: types.SimpleNamespace(txts=[name], boxes=[__import__('numpy').array([[0, 0], [1, 1]])])
        self.package = types.SimpleNamespace(__file__=str(Path(self.home) / "__init__.py"), RapidOCR=mock.Mock(side_effect=engine))
        self.enterContext(mock.patch.dict("sys.modules", rapidocr=self.package))
        image = io.BytesIO()
        Image.new("RGB", (4, 4)).save(image, format="PNG")
        self.png = image.getvalue()

    async def test_concurrent_tasks_keep_frozen_choices_and_thread_context(self):
        first = executor_models.prepare_ocr(snapshot())
        self.assertIs(executor_models.prepare_ocr(snapshot(revision=2)), first)
        self.package.RapidOCR.assert_called_once()
        second = executor_models.prepare_ocr(snapshot("second.onnx", 2))
        async def read(engine):
            with executor_models.ocr_scope(engine):
                await asyncio.sleep(0)
                return (await asyncio.to_thread(payment_guard._screen_nodes, self.png, 4, 4))[0][0]
        self.assertEqual(await asyncio.gather(read(first), read(second)), ["first.onnx", "second.onnx"])
        with self.assertRaisesRegex(RuntimeError, "PHONE_OCR_SETTINGS_REQUIRED"):
            payment_guard._screen_nodes(self.png, 4, 4)

    async def test_missing_disabled_wrong_protocol_and_escaping_files_fail_before_engine(self):
        for change in (lambda s: s.pop("ocr"), lambda s: s["ocr"].pop("cls"),
                       lambda s: s["ocr"]["det"].update(disabled=True),
                       lambda s: s["ocr"]["rec"]["provider"].update(wire_protocol="chat_completions"),
                       lambda s: s["ocr"]["rec"].update(model_id="../outside.onnx"),
                       lambda s: s["ocr"]["rec"].update(model_id="missing.onnx")):
            value = snapshot()
            change(value)
            with self.assertRaisesRegex(RuntimeError, "PHONE_OCR_SETTINGS_UNAVAILABLE"):
                executor_models.prepare_ocr(value)
        self.package.RapidOCR.assert_not_called()

    async def test_missing_settings_never_acquire_phone_and_direct_agent_also_refuses(self):
        import server
        settings = snapshot()
        settings.pop("ocr")
        with mock.patch.object(server, "_resolve_models", new=mock.AsyncMock(return_value=settings)), \
             mock.patch.object(server, "_errand") as lease, mock.patch.object(server, "_driver") as driver:
            result = await server._errand_task("fixture", 1, None, None, None, None, "fast")
            self.assertFalse(result["success"])
            self.assertIn("PHONE_OCR_SETTINGS_UNAVAILABLE", result["answer"])
            with self.assertRaisesRegex(RuntimeError, "PHONE_OCR_SETTINGS_UNAVAILABLE"):
                await server._agent("fixture", 1, None)
            lease.assert_not_called()
            driver.assert_not_called()
