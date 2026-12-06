"""Exercise Go -> Python AI -> Rust with a local fake paid-provider endpoint."""

import base64
import io
import json
import os
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
TOKEN = "lab-controller-test-token-32-characters"
WORKER_TOKEN = "lab-worker-test-token-32-characters"


def png_bytes():
    image = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    ImageDraw.Draw(image).ellipse((10, 10, 54, 54), fill=(30, 180, 110, 255))
    data = io.BytesIO()
    image.save(data, format="PNG")
    return data.getvalue()


class FakeProvider(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        json.loads(self.rfile.read(length))
        if self.path == "/v1/responses":
            body = {"output": [{"content": [{"type": "output_text", "text":
                     '{"action":"reconstruct","reason":"single view with inferred back"}'}]}]}
        elif self.path == "/v1/images/generations":
            body = {"data": [{"b64_json": base64.b64encode(png_bytes()).decode()}]}
        else:
            self.send_error(404)
            return
        payload = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_):
        pass


def wait_health(url):
    for _ in range(100):
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError):
            time.sleep(0.1)
    raise RuntimeError(f"Service did not become healthy: {url}")


def multipart(manifest, image):
    boundary = "object-lab-synthetic-test"
    payload = bytearray()
    for name, data in (("manifest", json.dumps(manifest).encode()), ("view:front", image)):
        payload.extend(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n".encode())
        payload.extend(data)
        payload.extend(b"\r\n")
    payload.extend(f"--{boundary}--\r\n".encode())
    return bytes(payload), f"multipart/form-data; boundary={boundary}"


def main():
    fake = ThreadingHTTPServer(("127.0.0.1", 8874), FakeProvider)
    Thread(target=fake.serve_forever, daemon=True).start()
    processes = []
    try:
        rust_env = dict(os.environ, OBJECT_ENGINE_BIND="127.0.0.1:8871")
        processes.append(subprocess.Popen([str(ROOT / "target/debug/object-engine-service.exe")], cwd=ROOT, env=rust_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        ai_env = dict(os.environ, OPENAI_API_KEY="local-fake-key", LAB_WORKER_TOKEN=WORKER_TOKEN,
                      OPENAI_API_URL="http://127.0.0.1:8874/v1")
        processes.append(subprocess.Popen([sys.executable, "-m", "uvicorn", "ai_service:app", "--app-dir", "lab", "--host", "127.0.0.1", "--port", "8873"], cwd=ROOT, env=ai_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        go_env = dict(os.environ, LAB_API_TOKEN=TOKEN, LAB_WORKER_TOKEN=WORKER_TOKEN,
                      LAB_AI_URL="http://127.0.0.1:8873", LAB_RUST_URL="http://127.0.0.1:8871",
                      LAB_BIND="127.0.0.1:8872")
        processes.append(subprocess.Popen([str(ROOT / "lab/go-control/object-lab-control.exe")], cwd=ROOT, env=go_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        for url in ("http://127.0.0.1:8871/api/health", "http://127.0.0.1:8873/health", "http://127.0.0.1:8872/health"):
            wait_health(url)
        manifest = {"mode": "fast", "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
                    "resolution": [32, 32, 32], "views": [{"id": "front", "projection": {
                    "horizontal": [1, 0, 0], "vertical": [0, 1, 0], "outward": [0, 0, 1],
                    "horizontal_range": [-1, 1], "vertical_range": [-1, 1]}}]}
        body, content_type = multipart(manifest, png_bytes())
        req = urllib.request.Request("http://127.0.0.1:8872/api/lab/reconstruct", body,
                                     {"Authorization": f"Bearer {TOKEN}", "Content-Type": content_type}, method="POST")
        with urllib.request.urlopen(req, timeout=120) as response:
            glb = response.read()
            if response.headers.get("X-Lab-Controller-Decision") != "reconstruct":
                raise RuntimeError("Controller decision header missing")
        if glb[:4] != b"glTF" or struct.unpack_from("<I", glb, 8)[0] != len(glb):
            raise RuntimeError("Invalid Rust GLB")
        image_req = urllib.request.Request("http://127.0.0.1:8872/api/lab/generate-image",
             json.dumps({"prompt": "a blue ceramic mug"}).encode(),
             {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(image_req, timeout=30) as response:
            result = json.load(response)
        if not result.get("generated") or base64.b64decode(result["b64_png"])[:8] != b"\x89PNG\r\n\x1a\n":
            raise RuntimeError("Image AI protocol failed")
        print(json.dumps({"status": "pass", "ai_provider": "local_fake", "rust_glb_bytes": len(glb),
                          "controller": "reconstruct", "generated_image": "png"}))
    finally:
        for process in reversed(processes):
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
        fake.shutdown()


if __name__ == "__main__":
    main()
