"""Loopback-only Step 05 mask to normalized little-endian Float32 depth."""
import asyncio

import numpy as np
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from object_depth_reference import generate_object_depth

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])
app.add_middleware(CORSMiddleware, allow_methods=["POST"], allow_headers=["Content-Type"],
                   allow_origins=[f"http://{host}:{port}" for host in ("localhost", "127.0.0.1")
                                  for port in (4200, 4217)])
lock = asyncio.Lock()


@app.post("/depth")
async def depth(request: Request, width: int, height: int, gamma: float, normalization: int,
                fixed: float, budget: int):
    if request.headers.get("content-type") != "application/octet-stream":
        raise HTTPException(415, "Expected binary mask")
    pixels = width * height
    if min(width, height) < 1 or pixels > 8_000_000 or normalization not in (0, 1, 2):
        raise HTTPException(400, "Invalid dimensions or normalization")
    if request.headers.get("content-length") != str(pixels):
        raise HTTPException(400, "Mask length mismatch")
    async with lock:
        mask = np.frombuffer(await request.body(), dtype=np.uint8).reshape(height, width)
        try:
            result = await asyncio.to_thread(
                generate_object_depth, mask, gamma=gamma, max_bytes=min(budget, 256_000_000),
                normalization=("global_max", "fixed_max", "per_component_max")[normalization],
                fixed_maximum=fixed)
        except (ValueError, MemoryError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return Response(result["normalized"].astype("<f4", copy=False).tobytes(),
                        media_type="application/octet-stream")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8791)
