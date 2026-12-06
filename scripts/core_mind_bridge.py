"""Loopback job bridge for the private Core Mind console."""

import argparse
import base64
import io
import json
import logging
import os
import re
import shutil
import struct
import subprocess
import threading
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from PIL import Image, ImageChops, ImageOps, UnidentifiedImageError

SITE = "https://object-reconstruction-engine-console.naturaloatmeal17.chatgpt.site"
MAX_IMAGE = 16 * 1024 * 1024
MAX_GLB = 64 * 1024 * 1024
EXPORTS = {
    "model.glb": "model/gltf-binary",
    "mesh.obj": "application/octet-stream",
    "render.png": "image/png",
}
ARTIFACT = re.compile(r"/api/core-mind/jobs/([a-f0-9]{32})(?:/(model\.glb|mesh\.obj|render\.png))?")
STATIC = Path(__file__).resolve().parent.parent / "core-mind" / "console"


class JobError(Exception):
    pass


def local_request(url, data=None, headers=None, timeout=5, limit=MAX_GLB):
    request = urllib.request.Request(url, data=data, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read(limit + 1)
    except urllib.error.HTTPError as exc:
        try:
            details = json.loads(exc.read(8192))
            description = details.get("error") or details.get("detail")
        except (ValueError, AttributeError):
            description = None
        raise JobError(description if isinstance(description, str) else f"Service returned HTTP {exc.code}.") from exc
    except (OSError, urllib.error.URLError) as exc:
        raise JobError("Could not reach the local engine service.") from exc
    if len(payload) > limit:
        raise JobError("Engine output exceeded the supported size.")
    return payload


def prepare_reference(raw):
    try:
        with Image.open(io.BytesIO(raw)) as original:
            if original.format not in {"PNG", "JPEG", "WEBP"} or original.width * original.height > 20_000_000:
                raise JobError("Choose PNG, JPEG or WebP with at most 20 million pixels.")
            image = ImageOps.exif_transpose(original).convert("RGBA")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise JobError("The reference image could not be decoded.") from exc
    image.thumbnail((640, 640), Image.Resampling.LANCZOS)
    if min(image.size) < 8:
        raise JobError("The image is too small.")

    alpha = image.getchannel("A")
    if alpha.getextrema()[0] >= 32:
        rgb = image.convert("RGB")
        w, h = rgb.size
        positions = [(x, y) for x in range(0, w, max(1, w // 16)) for y in (0, h - 1)]
        positions += [(x, y) for y in range(0, h, max(1, h // 16)) for x in (0, w - 1)]
        samples = [rgb.getpixel(point) for point in positions]
        background = tuple(sorted(channel)[len(channel) // 2] for channel in zip(*samples))
        near = sum(max(abs(a - b) for a, b in zip(sample, background)) <= 24 for sample in samples)
        if near < .8 * len(samples):
            raise JobError("Background could not be separated. Use a transparent cutout or a plain background.")
        differences = ImageChops.difference(rgb, Image.new("RGB", rgb.size, background)).split()
        distance = ImageChops.lighter(ImageChops.lighter(*differences[:2]), differences[2])
        alpha = distance.point(lambda value: 255 if value >= 32 else 0)
        image.putalpha(alpha)
    solid = alpha.point(lambda value: 255 if value >= 128 else 0)
    box = solid.getbbox()
    count = solid.histogram()[255]
    if not box or count < 32 or count >= image.width * image.height * .97:
        raise JobError("A usable foreground silhouette could not be found.")
    image = image.crop(box)
    image.thumbnail((448, 448), Image.Resampling.LANCZOS)
    square = Image.new("RGBA", (512, 512))
    square.paste(image, ((512 - image.width) // 2, (512 - image.height) // 2))
    buffer = io.BytesIO()
    square.save(buffer, format="PNG")
    return buffer.getvalue()


def reconstruct(engine, png):
    manifest = {
        "mode": "quality",
        "bounds": {"min": [-1, -1, -.40], "max": [1, 1, .40]},
        "resolution": [64, 64, 32],
        "views": [{"id": "front", "projection": {
            "horizontal": [1, 0, 0], "vertical": [0, 1, 0], "outward": [0, 0, 1],
            "horizontal_range": [-1, 1], "vertical_range": [-1, 1],
        }}],
    }
    boundary = uuid.uuid4().hex
    body = b"".join((
        f'--{boundary}\r\nContent-Disposition: form-data; name="manifest"\r\nContent-Type: application/json\r\n\r\n'.encode(),
        json.dumps(manifest).encode(),
        f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="view:front"; filename="front.png"\r\nContent-Type: image/png\r\n\r\n'.encode(),
        png,
        f"\r\n--{boundary}--\r\n".encode(),
    ))
    glb = local_request(engine + "/api/objects/reconstruct", body,
                        {"Content-Type": "multipart/form-data; boundary=" + boundary}, timeout=900)
    if len(glb) < 24 or struct.unpack_from("<4sII", glb) != (b"glTF", 2, len(glb)):
        raise JobError("The engine did not return a valid GLB.")
    return glb


def prompt_reference(url, token, prompt):
    suffix = (
        "\nCreate one centered orthographic front reference view of the entire subject. "
        "Use a flat, uniform light-gray background with no ground, shadow, text, or frame. "
        "Leave a clear margin around the whole silhouette."
    )
    body = json.dumps({"prompt": prompt + suffix, "size": "1024x1024"}).encode()
    raw = local_request(url + "/generate-image", body,
                        {"Content-Type": "application/json", "X-Lab-Worker-Token": token},
                        timeout=210, limit=24 * 1024 * 1024)
    try:
        result = json.loads(raw)
        if result.get("generated") is not True:
            raise ValueError("Expected generated image")
        return base64.b64decode(result["b64_png"], validate=True)
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        raise JobError("The image provider did not return a usable reference.") from exc


class Pipeline:
    def __init__(self, options, root):
        self.options = options
        self.root = root
        self.lock = threading.Lock()
        self.jobs = {}
        self.running = False
        self.blender = shutil.which(options.blender)

    def health(self):
        engine_ok = False
        prompt_ok = False
        try:
            health = json.loads(local_request(self.options.engine + "/api/health", timeout=2, limit=4096))
            engine_ok = health.get("status") == "ok" and health.get("engine") == "object-reconstruction"
        except (ValueError, AttributeError, JobError):
            pass
        if self.options.ai and self.options.token:
            try:
                ai = json.loads(local_request(self.options.ai + "/health", timeout=2, limit=4096))
                prompt_ok = bool(ai.get("provider_configured"))
            except (ValueError, AttributeError, JobError):
                pass
        return {"engine": engine_ok, "blender": bool(self.blender), "prompt": prompt_ok}

    def update(self, job, stage, status="running", error=None):
        with self.lock:
            self.jobs[job].update(stage=stage, status=status, error=error)
            if status in {"done", "failed"}:
                self.running = False

    def submit(self, kind, source):
        if not self.blender:
            raise JobError("Blender is unavailable on the engine PC.")
        if kind == "prompt" and not (self.options.ai and self.options.token):
            raise JobError("Prompt mode requires the configured image generation service.")
        with self.lock:
            if self.running:
                raise JobError("A reconstruction is already running.")
            while len(self.jobs) >= 4:
                expired = next(iter(self.jobs))
                shutil.rmtree(self.root / expired, ignore_errors=True)
                del self.jobs[expired]
            job = uuid.uuid4().hex
            self.jobs[job] = {"id": job, "status": "running", "stage": "Queued", "error": None}
            self.running = True
        threading.Thread(target=self.run, args=(job, kind, source), daemon=True).start()
        return self.snapshot(job)

    def snapshot(self, job):
        with self.lock:
            return self.jobs[job].copy() if job in self.jobs else None

    def run(self, job, kind, source):
        stage = "Preparing reference"
        folder = self.root / job
        try:
            folder.mkdir()
            if kind == "prompt":
                stage = "Generating reference image"
                self.update(job, stage)
                source = prompt_reference(self.options.ai, self.options.token, source)
            stage = "Preparing reference"
            self.update(job, stage)
            png = prepare_reference(source)
            stage = "Reconstructing model"
            self.update(job, stage)
            (folder / "model.glb").write_bytes(reconstruct(self.options.engine, png))
            stage = "Exporting mesh and render"
            self.update(job, stage)
            log_path = folder / "blender.log"
            with log_path.open("wb") as log:
                subprocess.run(
                    [self.blender, "-b", "-t", "4", "--factory-startup", "--python-exit-code", "2",
                     "--python", str(Path(__file__).with_name("core_mind_exports.py")), "--", str(folder)],
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=360,
                )
            if any(not (folder / name).is_file() or not (folder / name).stat().st_size for name in EXPORTS):
                raise JobError("The exporter did not produce every output.")
            self.update(job, "Complete", "done")
        except JobError as exc:
            self.update(job, stage, "failed", str(exc))
        except (OSError, subprocess.SubprocessError) as exc:
            logging.error("Job %s failed during %s: %s", job, stage, type(exc).__name__)
            self.update(job, stage, "failed", "The local exporter failed. Check Blender and the engine PC.")
        except Exception:
            logging.exception("Unexpected failure in job %s", job)
            self.update(job, stage, "failed", "The local pipeline encountered an unexpected error.")


class RequestHandler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(45)

    def log_message(self, *_args):
        pass

    def respond(self, code, body, mime, extra=None):
        origin = self.headers.get("Origin")
        self.send_response(code)
        if origin in self.server.origins:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        if mime:
            self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def json(self, code, payload):
        self.respond(code, json.dumps(payload).encode(), "application/json; charset=utf-8")

    def allowed(self):
        host = self.headers.get("Host")
        origin = self.headers.get("Origin")
        return host in self.server.hosts and (origin is None or origin in self.server.origins)

    def authorized(self):
        return self.allowed() and self.headers.get("X-Core-Mind") == "1"

    def do_OPTIONS(self):
        if not self.allowed() or not self.path.startswith("/api/core-mind/"):
            return self.json(403, {"error": "Origin denied."})
        return self.respond(204, b"", None, {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, X-Core-Mind",
            "Access-Control-Allow-Private-Network": "true",
        })

    def do_GET(self):
        path = urlsplit(self.path).path
        if self.allowed() and path in {"/", "/core-mind.html", "/core-mind.js", "/core-mind.css"}:
            name = "core-mind.html" if path == "/" else path[1:]
            kind = {"html": "text/html", "css": "text/css", "js": "text/javascript"}[name.rsplit(".", 1)[1]]
            data = (STATIC / name).read_bytes()
            if kind == "text/html":
                data = data.replace(b"<body>", b"<body data-local-mode>", 1)
            return self.respond(200, data, kind + "; charset=utf-8")
        if not self.authorized():
            return self.json(403, {"error": "Origin or request denied."})
        if path == "/api/core-mind/health":
            return self.json(200, self.server.pipeline.health())
        match = ARTIFACT.fullmatch(path)
        if not match:
            return self.json(404, {"error": "Not found."})
        job, name = match.groups()
        record = self.server.pipeline.snapshot(job)
        if not record:
            return self.json(404, {"error": "This job is no longer available."})
        if not name:
            return self.json(200, record)
        if record["status"] != "done":
            return self.json(409, {"error": "The output is not ready."})
        try:
            content = (self.server.pipeline.root / job / name).read_bytes()
        except FileNotFoundError:
            return self.json(404, {"error": "This output is no longer available."})
        return self.respond(200, content, EXPORTS[name], {"Content-Disposition": f'attachment; filename="{name}"'})

    def do_POST(self):
        if not self.authorized():
            return self.json(403, {"error": "Origin or request denied."})
        if self.path != "/api/core-mind/jobs":
            return self.json(404, {"error": "Not found."})
        mime = self.headers.get_content_type()
        if mime not in {"application/json", "image/png", "image/jpeg", "image/webp"}:
            return self.json(415, {"error": "Send PNG, JPEG, WebP or a text prompt."})
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        limit = 8192 if mime == "application/json" else MAX_IMAGE
        if not 0 < size <= limit:
            return self.json(413, {"error": "Input is empty or too large."})
        try:
            payload = self.rfile.read(size)
        except TimeoutError:
            return self.json(408, {"error": "The input upload timed out."})
        if len(payload) != size:
            return self.json(400, {"error": "The input upload is incomplete."})
        kind = "image"
        if mime == "application/json":
            try:
                prompt = json.loads(payload).get("prompt")
                if not isinstance(prompt, str) or not 3 <= len(prompt.strip()) <= 720:
                    raise ValueError("Invalid prompt")
                payload = prompt.strip()
            except (AttributeError, UnicodeError, ValueError):
                return self.json(400, {"error": "Enter a prompt of 3 to 720 characters."})
            kind = "prompt"
        try:
            return self.json(202, self.server.pipeline.submit(kind, payload))
        except JobError as exc:
            return self.json(409, {"error": str(exc)})


def loopback_url(value):
    address = urlsplit(value)
    if address.scheme != "http" or address.hostname not in {"localhost", "127.0.0.1"} or address.path.rstrip("/") or address.query or address.fragment or address.username:
        raise argparse.ArgumentTypeError("Expected a loopback service origin, such as http://127.0.0.1:8789.")
    return value.rstrip("/")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8792)
    parser.add_argument("--site-origin", action="append", default=[])
    parser.add_argument("--engine", type=loopback_url, default=os.getenv("OBJECT_ENGINE_URL", "http://127.0.0.1:8789"))
    parser.add_argument("--ai", type=loopback_url, default=os.getenv("CORE_MIND_AI_URL", "http://127.0.0.1:8791"))
    parser.add_argument("--blender", default=os.getenv("BLENDER_EXE", "blender"))
    options = parser.parse_args()
    options.token = os.getenv("LAB_WORKER_TOKEN", "")
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    with TemporaryDirectory(prefix="core-mind-") as temp:
        with ThreadingHTTPServer(("127.0.0.1", options.port), RequestHandler) as server:
            server.pipeline = Pipeline(options, Path(temp))
            server.hosts = {f"127.0.0.1:{options.port}", f"localhost:{options.port}"}
            server.origins = {SITE, *(f"http://{host}" for host in server.hosts), *options.site_origin}
            print(f"Core Mind is listening at http://127.0.0.1:{options.port}/", flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    main()
