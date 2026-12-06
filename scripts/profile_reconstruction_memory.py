"""Profile memory during GLB reconstruction with detailed stage-by-stage metrics."""
import json
import struct
import urllib.error
import urllib.request
from pathlib import Path
from typing import Dict, Any
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "outputs" / "memory-profiling"
OUTPUT.mkdir(parents=True, exist_ok=True)
URL = "http://127.0.0.1:8789/api/objects/reconstruct"
IMAGE_PATH = ROOT / "outputs" / "test-man-suit-transparent.png"


def get_service_memory() -> Dict[str, float]:
    """Get Rust service memory usage."""
    try:
        result = subprocess.run(
            ["wmic", "process", "where", "Name='object-engine-service.exe'", "get", "ProcessId,WorkingSetSize,PageFileUsage", "/format:csv"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        lines = result.stdout.strip().split("\n")
        if len(lines) > 1:
            parts = lines[1].split(",")
            return {
                "pid": parts[1].strip() if len(parts) > 1 else "unknown",
                "working_set_mb": float(parts[2]) / (1024 * 1024) if len(parts) > 2 else 0,
                "page_file_mb": float(parts[3]) / (1024 * 1024) if len(parts) > 3 else 0,
            }
    except Exception as e:
        print(f"Error getting service memory: {e}")
    return {"pid": "unknown", "working_set_mb": 0, "page_file_mb": 0}


def get_browser_memory() -> Dict[str, Any]:
    """Measure browser memory during reconstruction."""
    try:
        result = subprocess.run(
            ["wmic", "process", "where", "Name='chrome.exe' or Name='msedge.exe'", "get", "ProcessId,WorkingSetSize", "/format:csv"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        lines = result.stdout.strip().split("\n")
        total_ws = 0
        count = 0
        for line in lines[1:]:
            parts = line.split(",")
            if len(parts) >= 2:
                ws = float(parts[2]) / (1024 * 1024) if len(parts) > 2 else 0
                if ws > 0:
                    total_ws += ws
                    count += 1
        return {"total_working_set_mb": total_ws, "process_count": count}
    except Exception as e:
        print(f"Error measuring browser memory: {e}")
    return {"total_working_set_mb": 0, "process_count": 0}


def test_reconstruction_with_memory_profile(mode: str, resolution: list):
    """Run reconstruction with continuous memory monitoring."""
    manifest = {
        "mode": mode,
        "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
        "resolution": resolution,
        "views": [
            {
                "id": "front",
                "projection": {
                    "horizontal": [1, 0, 0],
                    "vertical": [0, 1, 0],
                    "outward": [0, 0, 1],
                    "horizontal_range": [-1, 1],
                    "vertical_range": [-1, 1],
                },
            }
        ],
        "material": {"base_color": [1, 1, 1, 1], "roughness": 0.6, "metallic": 0.1},
    }

    parts = [("manifest", json.dumps(manifest).encode())]
    parts.append(("view:front", IMAGE_PATH.read_bytes()))

    boundary = f"memory-profile-{mode}"
    body = bytearray()
    for name, value in parts:
        body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
        body.extend(value)
        body.extend(b"\r\n")
    body.extend(f'--{boundary}--\r\n'.encode())

    samples = []
    start_time = time.time()

    def sample_memory(label: str):
        """Take a memory sample."""
        service_mem = get_service_memory()
        browser_mem = get_browser_memory()
        elapsed = time.time() - start_time
        sample = {
            "label": label,
            "elapsed_seconds": round(elapsed, 3),
            "service": service_mem,
            "browser": browser_mem,
            "total_mb": service_mem["working_set_mb"] + browser_mem["total_working_set_mb"],
        }
        samples.append(sample)
        print(f"[{elapsed:.3f}s] {label}: Service {service_mem['working_set_mb']:.1f} MB, Browser {browser_mem['total_working_set_mb']:.1f} MB, Total {sample['total_mb']:.1f} MB")

    sample_memory("before_request")

    req = urllib.request.Request(
        URL,
        body,
        {"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )

    try:
        sample_memory("request_sent")
        with urllib.request.urlopen(req, timeout=180) as response:
            sample_memory("response_received")
            data = response.read()
            sample_memory("response_read")
            headers = response.headers
    except urllib.error.HTTPError as error:
        sample_memory("error")
        payload = json.loads(error.read())
        return {"mode": mode, "status": error.code, "error": payload, "samples": samples}

    sample_memory("validation_start")
    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 8)[0] == len(data)
    json_size = struct.unpack_from("<I", data, 12)[0]
    document = json.loads(data[20:20 + json_size])
    assert document["asset"]["version"] == "2.0"
    sample_memory("validation_complete")

    output = OUTPUT / f"memory-profile-{mode}-{resolution[0]}.glb"
    output.write_bytes(data)
    sample_memory("file_written")

    # Wait 5 seconds to see memory after cleanup
    print("Waiting 5 seconds for cleanup...")
    time.sleep(5)
    sample_memory("after_cleanup")

    report = {
        "mode": mode,
        "resolution": resolution,
        "status": 200,
        "faces": int(headers.get("x-object-faces", 0)),
        "glb_bytes": len(data),
        "glb_mb": len(data) / (1024 * 1024),
        "samples": samples,
        "summary": {
            "service_peak_mb": max(s["service"]["working_set_mb"] for s in samples),
            "browser_peak_mb": max(s["browser"]["total_working_set_mb"] for s in samples),
            "total_peak_mb": max(s["total_mb"] for s in samples),
            "duration_seconds": samples[-1]["elapsed_seconds"],
        },
    }

    output_file = OUTPUT / f"memory-profile-{mode}-{resolution[0]}-report.json"
    output_file.write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(f"\nMemory profiling complete for {mode} mode:")
    print(f"  Service peak: {report['summary']['service_peak_mb']:.1f} MB")
    print(f"  Browser peak: {report['summary']['browser_peak_mb']:.1f} MB")
    print(f"  Total peak: {report['summary']['total_peak_mb']:.1f} MB")
    print(f"  Duration: {report['summary']['duration_seconds']:.3f} s")
    print(f"  1 GiB cap: {'PASS' if report['summary']['total_peak_mb'] < 1024 else 'EXCEEDED'}")
    print(f"  300 MiB engine target: {'PASS' if report['summary']['service_peak_mb'] < 300 else 'EXCEEDED'}")

    return report


if __name__ == "__main__":
    print("Starting reconstruction memory profiling...")
    print("Make sure the Rust service is running on port 8789")
    print("And your browser is open for realistic memory measurement\n")

    results = []
    for mode, res in [("fast", [48, 48, 48]), ("quality", [64, 64, 64]), ("enhanced", [64, 64, 64])]:
        print(f"\n{'='*60}")
        print(f"Testing {mode.upper()} mode with resolution {res}")
        print(f"{'='*60}")
        result = test_reconstruction_with_memory_profile(mode, res)
        results.append(result)
        time.sleep(2)  # Wait between tests

    summary_file = OUTPUT / "memory-profile-summary.json"
    summary_file.write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"\nAll results saved to: {summary_file}")
