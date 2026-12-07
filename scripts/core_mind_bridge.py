"""Loopback job bridge for the private Core Mind console."""

import argparse
import base64
import io
import json
import logging
import math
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
from core_mind_alignment import review_opposite_views
from core_mind_materials import apply_pbr_maps

SITE = "https://object-reconstruction-engine-console.naturaloatmeal17.chatgpt.site"
MAX_IMAGE = 16 * 1024 * 1024
MAX_GLB = 256 * 1024 * 1024
MAX_MULTI = 40 * 1024 * 1024
CAMERAS = {
    "front": ([1, 0, 0], [0, 1, 0], [0, 0, 1]),
    "back": ([-1, 0, 0], [0, 1, 0], [0, 0, -1]),
    "right": ([0, 0, -1], [0, 1, 0], [1, 0, 0]),
    "left": ([0, 0, 1], [0, 1, 0], [-1, 0, 0]),
    "top": ([1, 0, 0], [0, 0, -1], [0, 1, 0]),
    "bottom": ([1, 0, 0], [0, 0, 1], [0, -1, 0]),
}
EXPORTS = {
    "model.glb": "model/gltf-binary",
    "mesh.obj": "application/octet-stream",
    "render.png": "image/png",
    "base-color.png": "image/png",
    "normal.png": "image/png",
    "roughness.png": "image/png",
}
OPTIONAL_EXPORTS = {"rigged.glb": "model/gltf-binary", "reference.png": "image/png", "alignment.json": "application/json"}
ARTIFACT_NAME = "|".join(re.escape(name) for name in (*EXPORTS, *OPTIONAL_EXPORTS))
ARTIFACT = re.compile(rf"/api/core-mind/jobs/([a-f0-9]{{32}})(?:/({ARTIFACT_NAME}))?")
MATERIAL_JOB = re.compile(r"/api/core-mind/jobs/([a-f0-9]{32})/materials")
STATIC = Path(__file__).resolve().parent.parent / "core-mind" / "console"
CONSOLE_ASSETS = {
    "/": ("core-mind.html", "text/html; charset=utf-8"),
    "/core-mind.html": ("core-mind.html", "text/html; charset=utf-8"),
    "/core-mind.js": ("core-mind.js", "text/javascript; charset=utf-8"),
    "/core-mind.css": ("core-mind.css", "text/css; charset=utf-8"),
    "/demo.mp4": ("demo.mp4", "video/mp4"),
    "/demo.png": ("demo.png", "image/png"),
}


class JobError(Exception):
    pass


def job_options(payload):
    rig = payload.get("rig", False)
    matte = payload.get("matte", False)
    resolution = payload.get("renderSize", 640)
    if type(rig) is not bool or type(matte) is not bool:
        raise JobError("Rig and matte options must be true or false.")
    if type(resolution) is not int or resolution not in {640, 1024, 1280, 1536}:
        raise JobError("Render size must be 640, 1024, 1280 or 1536 pixels.")
    return {"rig": rig, "matte": matte, "renderSize": resolution}


def single_image_input(encoded):
    try:
        if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_IMAGE + 2) // 3):
            raise ValueError()
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError) as exc:
        raise JobError("Send a PNG, JPEG or WebP image of at most 16 MiB.") from exc
    if not raw or len(raw) > MAX_IMAGE:
        raise JobError("The image must be at most 16 MiB.")
    return raw


def material_input(document):
    if not isinstance(document, dict) or not document.keys() <= {"normal", "roughness", "normalStrength"}:
        raise JobError("Send normal and/or roughness PNG atlas maps and optional normalStrength.")
    result = {}
    for name in ("normal", "roughness"):
        if name not in document:
            continue
        encoded = document[name]
        try:
            if not isinstance(encoded, str) or len(encoded) > 12 * 1024 * 1024:
                raise ValueError()
            raw = base64.b64decode(encoded, validate=True)
        except (ValueError, TypeError) as exc:
            raise JobError("Material maps must be base64 PNG images of at most 8 MiB.") from exc
        if not raw or len(raw) > 8 * 1024 * 1024:
            raise JobError("Each material map must be at most 8 MiB.")
        result[name] = raw
    if not result:
        raise JobError("Choose at least one normal or roughness PNG map.")
    strength = document.get("normalStrength", 1)
    if type(strength) not in (int, float) or not 0 <= strength <= 2:
        raise JobError("Normal strength must be between 0 and 2.")
    result["normal_strength"] = strength
    return result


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


def prepare_reference(raw, preserve_frame=False):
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
    if preserve_frame:
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        return buffer.getvalue()
    image = image.crop(box)
    image.thumbnail((448, 448), Image.Resampling.LANCZOS)
    square = Image.new("RGBA", (512, 512))
    square.paste(image, ((512 - image.width) // 2, (512 - image.height) // 2))
    buffer = io.BytesIO()
    square.save(buffer, format="PNG")
    return buffer.getvalue()


def multiview_input(payload):
    views = payload.get("views")
    dimensions = payload.get("dimensions", [2, 2, 2])
    mode = payload.get("mode", "quality")
    detail = payload.get("detail", 48)
    align = payload.get("alignOpposite", False)
    require_six = payload.get("requireSix", False)
    if type(align) is not bool or type(require_six) is not bool:
        raise JobError("Alignment and six-view options must be true or false.")
    if not isinstance(views, dict) or not 2 <= len(views) <= 6 or not {"front", "back"} <= views.keys() or not views.keys() <= CAMERAS.keys():
        raise JobError("Supply front and back, plus optional left, right, top and bottom views.")
    if require_six and views.keys() != CAMERAS.keys():
        raise JobError("Six-view mode needs front, back, left, right, top and bottom images.")
    if not isinstance(dimensions, list) or len(dimensions) != 3 or any(type(v) not in (int, float) or not math.isfinite(v) or not .001 <= v <= 1000 for v in dimensions):
        raise JobError("Enter three positive frame extents between 0.001 and 1000.")
    if mode not in {"quality", "enhanced"} or type(detail) is not int or not 16 <= detail <= 128:
        raise JobError("Choose quality or enhanced mode and detail from 16 to 128.")
    decoded = {}
    for name, encoded in views.items():
        try:
            if not isinstance(encoded, str) or len(encoded) > 6 * 1024 * 1024:
                raise ValueError()
            raw = base64.b64decode(encoded, validate=True)
        except (ValueError, TypeError) as exc:
            raise JobError("Each view must be a base64 image of at most 4 MiB.") from exc
        if not raw or len(raw) > 4 * 1024 * 1024:
            raise JobError("Each view must be at most 4 MiB.")
        decoded[name] = raw
    return {"views": decoded, "dimensions": dimensions, "mode": mode, "detail": detail, "alignOpposite": align}


def reconstruct(engine, png=None, multi=None, prepared_views=False, resolution=None, material=None):
    manifest = {
        "mode": "quality",
        "bounds": {"min": [-1, -1, -.40], "max": [1, 1, .40]},
        "resolution": [64, 64, 32],
        "views": [{"id": "front", "projection": {
            "horizontal": [1, 0, 0], "vertical": [0, 1, 0], "outward": [0, 0, 1],
            "horizontal_range": [-1, 1], "vertical_range": [-1, 1],
        }}],
    }
    images = {"front": png}
    if multi is not None:
        images = multi["views"] if prepared_views else {
            name: prepare_reference(raw, preserve_frame=True) for name, raw in multi["views"].items()
        }
        half = [value / 2 for value in multi["dimensions"]]
        manifest.update(mode=multi["mode"], bounds={"min": [-v for v in half], "max": half},
                        resolution=[multi["detail"]] * 3, views=[])
        for name in images:
            horizontal, vertical, outward = CAMERAS[name]
            extent = lambda axis: sum(abs(a) * b for a, b in zip(axis, half))
            manifest["views"].append({"id": name, "projection": {
                "horizontal": horizontal, "vertical": vertical, "outward": outward,
                "horizontal_range": [-extent(horizontal), extent(horizontal)],
                "vertical_range": [-extent(vertical), extent(vertical)],
            }})
    if resolution is not None:
        manifest["resolution"] = resolution
    if material is not None:
        manifest["material"] = material
    boundary = uuid.uuid4().hex
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="manifest"\r\nContent-Type: application/json\r\n\r\n'.encode(),
        json.dumps(manifest).encode(),
    ]
    for name, image in images.items():
        parts.extend([f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="view:{name}"; filename="{name}.png"\r\nContent-Type: image/png\r\n\r\n'.encode(), image])
    parts.append(f"\r\n--{boundary}--\r\n".encode())
    body = b"".join(parts)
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

    def update(self, job, stage, status="running", error=None, **details):
        with self.lock:
            self.jobs[job].update(stage=stage, status=status, error=error, **details)
            if status in {"done", "failed"}:
                self.running = False

    def submit(self, kind, source, options=None):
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
            self.jobs[job] = {"id": job, "status": "running", "stage": "Queued", "error": None,
                              "options": options or job_options({}), "artifacts": []}
            self.running = True
        threading.Thread(target=self.run, args=(job, kind, source), daemon=True).start()
        return self.snapshot(job)

    def snapshot(self, job):
        with self.lock:
            return self.jobs[job].copy() if job in self.jobs else None

    def run(self, job, kind, source):
        stage = "Preparing reference"
        folder = self.root / job
        settings = self.snapshot(job)["options"]
        try:
            folder.mkdir()
            if kind == "prompt":
                stage = "Generating reference image"
                self.update(job, stage)
                source = prompt_reference(self.options.ai, self.options.token, source)
            if kind == "materials":
                original = source["glb"]
                if source.get("reference"):
                    (folder / "reference.png").write_bytes(source["reference"])
                if source.get("alignment"):
                    (folder / "alignment.json").write_bytes(source["alignment"])
            else:
                stage = "Preparing reference"
                self.update(job, stage)
                if kind == "multiview":
                    views = {name: prepare_reference(raw, preserve_frame=True) for name, raw in source["views"].items()}
                    stage = "Reviewing opposite camera alignment"
                    self.update(job, stage)
                    views, alignment = review_opposite_views(views, align=source["alignOpposite"])
                    (folder / "alignment.json").write_text(
                        json.dumps({"view_count": len(views), "pairs": alignment}, indent=2), encoding="utf-8")
                    multi = {**source, "views": views}
                    png = views["front"]
                else:
                    multi = None
                    png = prepare_reference(source)
                (folder / "reference.png").write_bytes(png)
                stage = "Reconstructing model"
                self.update(job, stage)
                original = reconstruct(self.options.engine, png, multi, prepared_views=True)
            (folder / "source.glb").write_bytes(original)
            stage = "Preparing PBR material maps"
            self.update(job, stage)
            options = {key: source[key] for key in ("normal", "roughness", "normal_strength") if key in source} if kind == "materials" else {}
            try:
                model, maps = apply_pbr_maps(original, matte=settings["matte"], **options)
            except ValueError as exc:
                raise JobError(str(exc)) from exc
            (folder / "model.glb").write_bytes(model)
            for name, content in maps.items():
                (folder / name).write_bytes(content)
            stage = "Exporting mesh and render"
            self.update(job, stage)
            log_path = folder / "blender.log"
            with log_path.open("wb") as log:
                subprocess.run(
                    [self.blender, "-b", "-t", "4", "--factory-startup", "--python-exit-code", "2",
                     "--python", str(Path(__file__).with_name("core_mind_exports.py")), "--", str(folder),
                     "--resolution", str(settings["renderSize"])],
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=360,
                )
            if any(not (folder / name).is_file() or not (folder / name).stat().st_size for name in EXPORTS):
                raise JobError("The exporter did not produce every output.")
            warning = None
            if settings["rig"]:
                stage = "Adding root rig"
                self.update(job, stage)
                with (folder / "rig.log").open("wb") as log:
                    try:
                        subprocess.run(
                            [self.blender, "-b", "-t", "2", "--factory-startup", "--python-exit-code", "2",
                             "--python", str(Path(__file__).with_name("core_mind_rig.py")), "--", str(folder)],
                            stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=240,
                        )
                        if not (folder / "rigged.glb").stat().st_size:
                            raise OSError("Rig file is empty")
                    except (OSError, subprocess.SubprocessError):
                        warning = "The model and render are ready. The optional root rig failed."
                        (folder / "rigged.glb").unlink(missing_ok=True)
                        logging.warning("Root rig failed for %s. See rig.log.", job)
            artifacts = [name for name in (*EXPORTS, *OPTIONAL_EXPORTS) if (folder / name).is_file()]
            self.update(job, "Complete", "done", artifacts=artifacts, warning=warning)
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
        if self.allowed() and path in CONSOLE_ASSETS:
            name, kind = CONSOLE_ASSETS[path]
            try:
                data = (STATIC / name).read_bytes()
            except FileNotFoundError:
                return self.json(404, {"error": "Console asset is missing."})
            if name == "core-mind.html":
                data = data.replace(b"<body>", b"<body data-local-mode>", 1)
            if name == "demo.mp4":
                return self.video(data, kind)
            return self.respond(200, data, kind)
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
        return self.respond(200, content, (EXPORTS | OPTIONAL_EXPORTS)[name], {"Content-Disposition": f'attachment; filename="{name}"'})

    def video(self, data, kind):
        range_header = self.headers.get("Range")
        extra = {"Accept-Ranges": "bytes"}
        if not range_header:
            return self.respond(200, data, kind, extra)
        match = re.fullmatch(r"bytes=([0-9]{0,12})-([0-9]{0,12})", range_header)
        if not match or not (match[1] or match[2]):
            return self.respond(416, b"", None, {"Content-Range": f"bytes */{len(data)}"})
        start = int(match[1]) if match[1] else max(0, len(data) - int(match[2]))
        end = min(len(data) - 1, int(match[2])) if match[1] and match[2] else len(data) - 1
        if start > end:
            return self.respond(416, b"", None, {"Content-Range": f"bytes */{len(data)}"})
        extra["Content-Range"] = f"bytes {start}-{end}/{len(data)}"
        return self.respond(206, data[start:end + 1], kind, extra)

    def do_POST(self):
        if not self.authorized():
            return self.json(403, {"error": "Origin or request denied."})
        material_match = MATERIAL_JOB.fullmatch(self.path)
        if self.path != "/api/core-mind/jobs" and not material_match:
            return self.json(404, {"error": "Not found."})
        mime = self.headers.get_content_type()
        if mime not in {"application/json", "image/png", "image/jpeg", "image/webp"}:
            return self.json(415, {"error": "Send PNG, JPEG, WebP or a text prompt."})
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        limit = MAX_MULTI if mime == "application/json" else MAX_IMAGE
        if not 0 < size <= limit:
            return self.json(413, {"error": "Input is empty or too large."})
        try:
            payload = self.rfile.read(size)
        except TimeoutError:
            return self.json(408, {"error": "The input upload timed out."})
        if len(payload) != size:
            return self.json(400, {"error": "The input upload is incomplete."})
        kind = "image"
        options = job_options({})
        if material_match:
            if mime != "application/json":
                return self.json(415, {"error": "Send material maps as JSON."})
            try:
                maps = material_input(json.loads(payload))
                record = self.server.pipeline.snapshot(material_match[1])
                if not record or record["status"] != "done":
                    return self.json(409, {"error": "Choose a completed reconstruction first."})
                folder = self.server.pipeline.root / material_match[1]
                maps["glb"] = (folder / "source.glb").read_bytes()
                if "reference.png" in record["artifacts"]:
                    maps["reference"] = (folder / "reference.png").read_bytes()
                if "alignment.json" in record["artifacts"]:
                    maps["alignment"] = (folder / "alignment.json").read_bytes()
                return self.json(202, self.server.pipeline.submit("materials", maps, record["options"]))
            except (ValueError, UnicodeError):
                return self.json(400, {"error": "Invalid material JSON."})
            except FileNotFoundError:
                return self.json(404, {"error": "The source reconstruction is no longer available."})
            except JobError as exc:
                return self.json(400, {"error": str(exc)})
        if mime == "application/json":
            try:
                document = json.loads(payload)
                if not isinstance(document, dict):
                    raise ValueError("Invalid request")
                options = job_options(document)
                if "views" in document:
                    payload = multiview_input(document)
                    kind = "multiview"
                elif "image" in document:
                    payload = single_image_input(document["image"])
                else:
                    prompt = document.get("prompt")
                    if not isinstance(prompt, str) or not 3 <= len(prompt.strip()) <= 720:
                        raise ValueError("Invalid prompt")
                    payload = prompt.strip()
                    kind = "prompt"
            except JobError as exc:
                return self.json(400, {"error": str(exc)})
            except (AttributeError, UnicodeError, ValueError):
                return self.json(400, {"error": "Enter a prompt of 3 to 720 characters."})
        try:
            return self.json(202, self.server.pipeline.submit(kind, payload, options))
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
