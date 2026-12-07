"""Bridge contracts and opt-in real Rust/Blender multi-view integration."""
import base64
import io
import json
import os
from pathlib import Path
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from types import SimpleNamespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image, ImageDraw
import core_mind_bridge as bridge
from core_mind_alignment import read_rgba, review_opposite_views, translated
from core_mind_materials import png, read_glb

ROOT = Path(__file__).resolve().parents[1]


def reference(color=(200, 80, 40, 255)):
    image = Image.new("RGBA", (48, 64))
    ImageDraw.Draw(image).ellipse((10, 8, 37, 55), fill=color)
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


def payload():
    return {"views": {name: base64.b64encode(raw).decode() for name, raw in calibrated_fixture().items()},
            "dimensions": [2, 2, 2], "detail": 40, "mode": "quality", "requireSix": True}


def calibrated_fixture():
    """Render exact orthographic color and silhouettes of a stepped solid."""
    cells = {(x, y, z) for x in range(-16, 14) for y in range(-13, 3) for z in range(-10, 13)}
    cells.update((x, y, z) for x in range(-11, 4) for y in range(3, 16) for z in range(-5, 10))
    images = {}
    for name, (horizontal, vertical, outward) in bridge.CAMERAS.items():
        image = Image.new("RGBA", (64, 64))
        depth = {}
        for cell in cells:
            point = tuple(v + .5 for v in cell)
            x = int(32 + sum(a*b for a, b in zip(point, horizontal)))
            y = int(32 - sum(a*b for a, b in zip(point, vertical)))
            z = sum(a*b for a, b in zip(point, outward))
            if z <= depth.get((x, y), -64):
                continue
            depth[(x, y)] = z
            color = (82, 139, 175, 255) if cell[1] < 3 else (201, 137, 78, 255)
            image.putpixel((x, y), color)
        images[name] = png(image)
    return images


def rigid_reference():
    image = Image.new("RGBA", (96, 96))
    ImageDraw.Draw(image).polygon([(16, 76), (16, 49), (42, 49), (42, 21), (77, 21), (77, 76)],
                                  fill=(85, 151, 183, 255))
    return png(image)


class DemoImageProvider(BaseHTTPRequestHandler):
    """Exercise the provider boundary without any paid requests."""

    def log_message(self, *_args):
        pass

    def send_json(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.send_json(200, {"provider_configured": True})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != "/generate-image" or self.headers.get("X-Lab-Worker-Token") != "local-demo-test":
            self.send_json(403, {"error": "Invalid provider request"})
        elif not body["prompt"].startswith("A stepped blue block"):
            self.send_json(400, {"error": "Missing test prompt"})
        else:
            self.send_json(200, {"generated": True, "b64_png": base64.b64encode(rigid_reference()).decode()})


class BridgeContracts(unittest.TestCase):
    def test_multiview_preserves_frame_and_pixels(self):
        raw = reference()
        with Image.open(io.BytesIO(raw)) as before, Image.open(io.BytesIO(bridge.prepare_reference(raw, True))) as after:
            self.assertEqual(before.size, after.size)
            self.assertEqual(before.tobytes(), after.tobytes())

    def test_invalid_views_dimensions_and_modes(self):
        for change in [{"views": {"front": "AA=="}}, {"dimensions": [1, float("nan"), 1]},
                       {"detail": True}, {"mode": "fast"}, {"views": {"front": "!!!", "back": "!!!"}}]:
            with self.subTest(change=change), self.assertRaises(bridge.JobError):
                bridge.multiview_input({**payload(), **change})

    def test_six_cameras_are_right_handed(self):
        for right, up, forward in bridge.CAMERAS.values():
            cross = [right[1]*up[2]-right[2]*up[1], right[2]*up[0]-right[0]*up[2], right[0]*up[1]-right[1]*up[0]]
            self.assertEqual(cross, forward)

    def test_invalid_material_requests(self):
        for request in [{}, {"normal": "!!!"}, {"normal": "AA==", "normalStrength": True}, {"normal": "AA==", "unknown": 1}]:
            with self.subTest(request=request), self.assertRaises(bridge.JobError):
                bridge.material_input(request)

    def test_studio_options_and_single_image_limits(self):
        self.assertEqual(bridge.job_options({"rig": True, "matte": True, "renderSize": 1536}),
                         {"rig": True, "matte": True, "renderSize": 1536})
        for bad in [{"rig": "true"}, {"matte": 1}, {"renderSize": 9999}, {"renderSize": 640.0}]:
            with self.subTest(bad=bad), self.assertRaises(bridge.JobError):
                bridge.job_options(bad)
        image = rigid_reference()
        self.assertEqual(bridge.single_image_input(base64.b64encode(image).decode()), image)
        with self.assertRaises(bridge.JobError):
            bridge.single_image_input("?!")

    def test_opposite_alignment_uses_the_correct_flip_axis(self):
        images = calibrated_fixture()
        images["left"] = png(translated(read_rgba(images["left"]), 3, -2))
        images["bottom"] = png(translated(read_rgba(images["bottom"]), 2, 3))
        corrected, pairs = review_opposite_views(images, align=True)
        by_name = {pair["other"]: pair for pair in pairs}
        self.assertEqual(by_name["left"]["pixel_shift"], [-3, 2])
        self.assertEqual(by_name["bottom"]["pixel_shift"], [-2, -3])
        self.assertEqual(by_name["left"]["silhouette_iou_after"], 1)
        self.assertEqual(by_name["bottom"]["silhouette_iou_after"], 1)
        self.assertEqual(corrected["right"], images["right"])
        with self.assertRaisesRegex(bridge.JobError, "Six-view"):
            bridge.multiview_input({"requireSix": True, "views": {
                name: base64.b64encode(images[name]).decode() for name in ("front", "back")}})

    @unittest.skipUnless(os.getenv("CORE_MIND_INTEGRATION") == "1", "Set CORE_MIND_INTEGRATION=1 for Rust + Blender")
    def test_real_six_view_http_exports(self):
        from audit_calibrated_reconstruction import analyse_model

        blender = os.getenv("BLENDER_EXE") or shutil.which("blender")
        self.assertTrue(blender, "Set BLENDER_EXE for integration")
        output = ROOT / "outputs" / "core-mind-release-check"
        output.mkdir(parents=True, exist_ok=True)
        (output / "verification.json").unlink(missing_ok=True)
        with socket.socket() as port_probe:
            port_probe.bind(("127.0.0.1", 0))
            address = f"127.0.0.1:{port_probe.getsockname()[1]}"
        engine_url = f"http://{address}"
        env = {**os.environ, "OBJECT_ENGINE_BIND": address, "OTEL_TRACES_EXPORTER": "none"}
        target_dir = ROOT / env.get("CARGO_TARGET_DIR", "target")
        executable_name = "object-engine-service.exe" if os.name == "nt" else "object-engine-service"
        with (output / "service.log").open("wb") as log:
            build = subprocess.run(["cargo", "build", "--locked", "-p", "object-engine-service", "--target-dir", str(target_dir)],
                                   cwd=ROOT, env=env, stdout=log, stderr=log)
            self.assertEqual(build.returncode, 0, "Could not build Rust service; inspect service.log")
            service = subprocess.Popen([str(target_dir / "debug" / executable_name)], cwd=ROOT, env=env, stdout=log, stderr=log)
            try:
                for _ in range(180):
                    self.assertIsNone(service.poll(), "Rust service exited; inspect service.log")
                    try:
                        response = bridge.local_request(engine_url + "/api/health", timeout=1, limit=4096)
                        if json.loads(response).get("engine") == "object-reconstruction":
                            break
                    except bridge.JobError:
                        pass
                    time.sleep(.5)
                else:
                    self.fail("Rust service did not start")
                with (tempfile.TemporaryDirectory() as temp,
                      ThreadingHTTPServer(("127.0.0.1", 0), bridge.RequestHandler) as server,
                      ThreadingHTTPServer(("127.0.0.1", 0), DemoImageProvider) as provider):
                    host = f"127.0.0.1:{server.server_port}"
                    server.hosts, server.origins = {host}, {f"http://{host}"}
                    server.pipeline = bridge.Pipeline(SimpleNamespace(blender=blender, engine=engine_url,
                        ai=f"http://127.0.0.1:{provider.server_port}", token="local-demo-test"), Path(temp))
                    worker = threading.Thread(target=server.serve_forever, daemon=True)
                    ai_worker = threading.Thread(target=provider.serve_forever, daemon=True)
                    worker.start()
                    ai_worker.start()
                    def request(path, body=None):
                        req = urllib.request.Request(f"http://{host}{path}", data=body, headers={"X-Core-Mind": "1", "Content-Type": "application/json"})
                        with urllib.request.urlopen(req, timeout=30) as response:
                            return response.read()
                    try:
                        for asset in ["/", "/core-mind.js", "/core-mind.css", "/demo.png", "/demo.mp4"]:
                            self.assertTrue(request(asset))
                        with urllib.request.urlopen(urllib.request.Request(f"http://{host}/demo.mp4",
                                headers={"Range": "bytes=0-15"}), timeout=5) as video:
                            self.assertEqual(video.status, 206)
                            self.assertEqual(len(video.read()), 16)
                        self.assertTrue(json.loads(request("/api/core-mind/health"))["prompt"])

                        def completed(path, data):
                            job = json.loads(request(path, json.dumps(data).encode()))
                            deadline = time.monotonic() + 420
                            while job["status"] == "running" and time.monotonic() < deadline:
                                time.sleep(.5)
                                job = json.loads(request(f'/api/core-mind/jobs/{job["id"]}'))
                            self.assertEqual(job["status"], "done", job)
                            return job

                        job = completed("/api/core-mind/jobs", {**payload(), "rig": True, "matte": True})
                        self.assertIn("reference.png", job["artifacts"])
                        self.assertIn("rigged.glb", job["artifacts"], job)
                        self.assertIsNone(job["warning"], job)
                        for name in bridge.EXPORTS:
                            (output / name).write_bytes(request(f'/api/core-mind/jobs/{job["id"]}/{name}'))
                        for name in bridge.OPTIONAL_EXPORTS:
                            (output / name).write_bytes(request(f'/api/core-mind/jobs/{job["id"]}/{name}'))
                        data = (output / "model.glb").read_bytes()
                        self.assertEqual(struct.unpack_from("<4sII", data), (b"glTF", 2, len(data)))
                        document = json.loads(data[20:20+struct.unpack_from("<I", data, 12)[0]])
                        self.assertTrue(document["images"])
                        self.assertIn("KHR_materials_specular", document["extensionsUsed"])
                        fusion = analyse_model(data, {name: read_rgba(raw) for name, raw in calibrated_fixture().items()}, [2, 2, 2])
                        self.assertEqual(fusion["connected_components"], 1, fusion)
                        self.assertEqual(fusion["boundary_edges"], 0, fusion)
                        self.assertEqual(fusion["edges_with_more_than_two_faces"], 0, fusion)
                        self.assertEqual(fusion["duplicate_triangles"], 0, fusion)
                        self.assertEqual(fusion["overlapping_uv_tiles"], 0, fusion)
                        self.assertTrue(all(view["iou"] >= .85 for view in fusion["camera_silhouettes"].values()), fusion)
                        low, high = fusion["mesh_bounds_model_units"]
                        self.assertAlmostEqual(high[2] - low[2], 23 / 32, delta=.1)
                        rigged, rigged_bin = read_glb((output / "rigged.glb").read_bytes())
                        _, original_bin = read_glb(data)
                        self.assertEqual(rigged_bin[:len(original_bin)], original_bin)
                        self.assertEqual(rigged["materials"], document["materials"])
                        self.assertEqual(len(rigged["skins"][0]["joints"]), 1)
                        for mesh in document["meshes"]:
                            for primitive in mesh["primitives"]:
                                self.assertIn("NORMAL", primitive["attributes"])
                                self.assertIn("TEXCOORD_0", primitive["attributes"])
                        obj = (output / "mesh.obj").read_text()
                        self.assertIn("\nvt ", obj)
                        self.assertIn("\nvn ", obj)
                        with Image.open(output / "render.png") as image:
                            self.assertEqual(image.size, (640, 640))
                        imported_audit = json.loads((Path(temp) / job["id"] / "blender-material-audit.json").read_text())
                        textured = [item for item in imported_audit if item["base_color_linked"]]
                        self.assertTrue(textured)
                        self.assertTrue(all(item["normal_linked"] and item["roughness_linked"] for item in textured), imported_audit)
                        self.assertTrue(all("Non-Color" in item["image_color_spaces"] for item in textured), imported_audit)
                        (output / "blender-material-audit.json").write_text(json.dumps(imported_audit, indent=2))
                        custom = {"normal": base64.b64encode(png(Image.new("RGB", (1, 1), (155, 128, 250)))).decode(),
                                  "roughness": base64.b64encode(png(Image.new("L", (1, 1), 73))).decode(), "normalStrength": .7}
                        mapped = completed(f'/api/core-mind/jobs/{job["id"]}/materials', custom)
                        self.assertIn("rigged.glb", mapped["artifacts"], mapped)
                        mapped_bytes = request(f'/api/core-mind/jobs/{mapped["id"]}/model.glb')
                        changed, changed_bin = read_glb(mapped_bytes)
                        before, before_bin = read_glb(data)
                        self.assertEqual(changed["meshes"], before["meshes"])
                        for accessor in before["accessors"]:
                            view = before["bufferViews"][accessor["bufferView"]]
                            start, length = view.get("byteOffset", 0), view["byteLength"]
                            self.assertEqual(changed_bin[start:start+length], before_bin[start:start+length])
                        material = next(m for m in changed["materials"] if "normalTexture" in m)
                        self.assertEqual(material["normalTexture"]["scale"], .7)
                        self.assertEqual(material["extras"]["pbrMapEvidence"]["roughness"], "user_supplied_uv_atlas")
                        (output / "model-custom-pbr.glb").write_bytes(mapped_bytes)
                        (output / "render-custom-pbr.png").write_bytes(request(f'/api/core-mind/jobs/{mapped["id"]}/render.png'))
                        single = completed("/api/core-mind/jobs", {"image": base64.b64encode(rigid_reference()).decode(),
                                                                   "renderSize": 1024})
                        prompt = completed("/api/core-mind/jobs", {"prompt": "A stepped blue block"})
                        for name, other in (("single", single), ("prompt-mocked-provider", prompt)):
                            (output / f"{name}.glb").write_bytes(request(f'/api/core-mind/jobs/{other["id"]}/model.glb'))
                            (output / f"{name}.png").write_bytes(request(f'/api/core-mind/jobs/{other["id"]}/render.png'))
                        with Image.open(output / "single.png") as image:
                            self.assertEqual(image.size, (1024, 1024))
                        self.assertEqual((output / "single.glb").read_bytes(), (output / "prompt-mocked-provider.glb").read_bytes())
                        (output / "verification.json").write_text(json.dumps({
                            "status": "passed", "six_view_fixture": "six orthographic captures of one asymmetric synthetic stepped solid",
                            "single_view_fixture": "asymmetric stepped blue block", "prompt_provider": "local mock",
                            "six_view_mesh": fusion, "files": job["artifacts"]}, indent=2))
                    finally:
                        server.shutdown()
                        provider.shutdown()
                        worker.join(timeout=5)
                        ai_worker.join(timeout=5)
            finally:
                if service.poll() is None:
                    service.terminate()
                    service.wait(timeout=10)


if __name__ == "__main__":
    unittest.main(verbosity=2)
