"""AI workers for lab planning and optional image generation.

No model output is treated as an executable command. The Go controller owns
the reconstruction request and validates the allowed decision enum.
"""

import asyncio
import atexit
import base64
import hmac
import json
import os
from urllib import error, request

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.propagate import set_global_textmap
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import Status, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

app = FastAPI(title="Object Lab AI", docs_url=None, redoc_url=None)


def configure_tracing() -> None:
    set_global_textmap(TraceContextTextMapPropagator())
    disabled = os.getenv("OTEL_SDK_DISABLED", "").lower() == "true"
    disabled = disabled or os.getenv("OTEL_TRACES_EXPORTER", "otlp").lower() == "none"
    if not disabled:
        provider = TracerProvider(resource=Resource.create({
            "service.name": os.getenv("OTEL_SERVICE_NAME", "object-lab-ai"),
            "service.namespace": "object-lab",
        }))
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
        trace.set_tracer_provider(provider)
        atexit.register(provider.shutdown)
    FastAPIInstrumentor.instrument_app(app)


configure_tracing()
_tracer = trace.get_tracer("object-lab.ai")

IMAGE_MODEL = os.getenv("LAB_IMAGE_MODEL", "gpt-image-2.6-flare")
CONTROL_MODEL = os.getenv("LAB_CONTROL_MODEL", "gpt-6-luna")
BOUNDARY_MODEL = os.getenv("LAB_BOUNDARY_MODEL", "boundary-hints-mock")
API_URL = os.getenv("OPENAI_API_URL", "https://api.openai.com/v1").rstrip("/")


class PlanInput(BaseModel):
    view_count: int = Field(ge=1, le=8)
    mode: str = Field(pattern="^(fast|quality|enhanced)$")
    requested_inferred_geometry: bool = True


class ImageInput(BaseModel):
    prompt: str = Field(min_length=3, max_length=1000)
    size: str = Field(default="1024x1024", pattern=r"^\d{3,4}x\d{3,4}$")


class BoundaryInput(BaseModel):
    width: int = Field(ge=1, le=16384)
    height: int = Field(ge=1, le=16384)
    alpha_bbox: list[int] | None = Field(default=None, min_length=4, max_length=4)
    identity_preserve: bool = True


def _post_openai(path: str, payload: dict, timeout: int) -> dict:
    operation = "image_generation" if path == "/images/generations" else "response_generation"
    attributes = {
        "gen_ai.system": "openai",
        "gen_ai.operation.name": operation,
        "http.request.method": "POST",
        "url.path": path,
    }
    if isinstance(payload.get("model"), str):
        attributes["gen_ai.request.model"] = payload["model"]
    with _tracer.start_as_current_span("ai.provider.request", attributes=attributes) as span:
        key = os.getenv("OPENAI_API_KEY")
        if not key:
            span.set_attribute("error.type", "configuration")
            span.set_status(Status(StatusCode.ERROR, "provider key is not configured"))
            raise HTTPException(status_code=503, detail="OPENAI_API_KEY is not configured")
        body = json.dumps(payload).encode("utf-8")
        req = request.Request(
            API_URL + path,
            body,
            {"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with request.urlopen(req, timeout=timeout) as response:
                span.set_attribute("http.response.status_code", response.status)
                return json.load(response)
        except error.HTTPError as exc:
            span.set_attribute("http.response.status_code", exc.code)
            span.set_attribute("error.type", "provider_http_error")
            span.set_status(Status(StatusCode.ERROR, "provider request failed"))
            # Never pass upstream error bodies to the browser: they may contain input.
            raise HTTPException(status_code=502, detail=f"AI provider returned HTTP {exc.code}") from exc
        except (error.URLError, TimeoutError) as exc:
            span.set_attribute("error.type", type(exc).__name__)
            span.set_status(Status(StatusCode.ERROR, "provider unavailable"))
            raise HTTPException(status_code=502, detail="AI provider unavailable") from exc


def _response_text(data: dict) -> str:
    parts = []
    for item in data.get("output", []):
        for content in item.get("content", []):
            if content.get("type") == "output_text":
                parts.append(content.get("text", ""))
    return "".join(parts)


def _worker_auth(x_lab_worker_token: str | None) -> None:
    expected = os.getenv("LAB_WORKER_TOKEN", "")
    if len(expected) < 32 or not x_lab_worker_token or not hmac.compare_digest(
        x_lab_worker_token, expected
    ):
        raise HTTPException(status_code=401, detail="unauthorized")


@app.get("/health")
def health():
    return {"status": "ok", "image_model": IMAGE_MODEL, "control_model": CONTROL_MODEL,
            "provider_configured": bool(os.getenv("OPENAI_API_KEY"))}


@app.post("/plan")
async def plan(body: PlanInput, x_lab_worker_token: str | None = Header(default=None)):
    _worker_auth(x_lab_worker_token)
    prompt = (
        "You control a generic object-reconstruction lab. Choose exactly one action: "
        "reconstruct, request_more_views, or stop. A single view may reconstruct "
        "an inferred back; label it inferred. Never claim metric depth or unseen "
        "texture was observed. Reply only with JSON keys action and reason; "
        "reason maximum 240 characters. Input: " + body.model_dump_json()
    )
    data = await asyncio.to_thread(
        _post_openai, "/responses",
        {"model": CONTROL_MODEL, "input": prompt, "max_output_tokens": 180}, 60,
    )
    try:
        choice = json.loads(_response_text(data))
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=502, detail="Controller returned invalid JSON") from exc
    if not isinstance(choice, dict) or choice.get("action") not in {
        "reconstruct", "request_more_views", "stop"
    } or not isinstance(choice.get("reason"), str) or len(choice["reason"]) > 240:
        raise HTTPException(status_code=502, detail="Controller returned invalid decision")
    return {"action": choice["action"], "reason": choice["reason"], "model": CONTROL_MODEL}


@app.post("/generate-image")
async def generate_image(body: ImageInput, x_lab_worker_token: str | None = Header(default=None)):
    _worker_auth(x_lab_worker_token)
    # Image generation is a separate, explicitly requested branch; generated
    # views never become measured evidence for a real photographed object.
    data = await asyncio.to_thread(
        _post_openai, "/images/generations",
        {"model": IMAGE_MODEL, "prompt": body.prompt, "size": body.size,
         "quality": "low", "output_format": "png", "n": 1}, 180,
    )
    encoded = data.get("data", [{}])[0].get("b64_json")
    if not isinstance(encoded, str):
        raise HTTPException(status_code=502, detail="Image provider returned no PNG")
    try:
        image = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise HTTPException(status_code=502, detail="Image provider returned invalid data") from exc
    if not image.startswith(b"\x89PNG\r\n\x1a\n"):
        raise HTTPException(status_code=502, detail="Image provider did not return PNG")
    return {"model": IMAGE_MODEL, "mime_type": "image/png", "b64_png": encoded,
            "generated": True, "observed_geometry": False}


@app.post("/boundary-hints")
def boundary_hints(body: BoundaryInput, x_lab_worker_token: str | None = Header(default=None)):
    """Return a deterministic mock curve contract for Step 2 integration tests.

    This endpoint does not claim to segment pixels or preserve identity by itself.
    The local WASM mask engine remains the source of the final boundary.
    """
    _worker_auth(x_lab_worker_token)
    if body.alpha_bbox is None:
        bbox = [0, 0, body.width - 1, body.height - 1]
    else:
        x, y, w, h = body.alpha_bbox
        if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > body.width or y + h > body.height:
            raise HTTPException(status_code=422, detail="alpha_bbox must fit inside the image")
        bbox = [x, y, w, h]
    x, y, w, h = bbox
    curve = [[x, y], [x + w - 1, y], [x + w - 1, y + h - 1], [x, y + h - 1]]
    return {
        "model": BOUNDARY_MODEL,
        "mock": True,
        "identity_preserve": body.identity_preserve,
        "coordinate_space": "image_pixels",
        "curve": curve,
        "bbox": bbox,
        "final_mask_owner": "local_wasm_step02",
    }
