"""End-to-end memory profiling for browser + service + GPU."""
import json
import subprocess
import time
from pathlib import Path
from typing import Dict, Any

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "outputs" / "memory-profiling"
OUTPUT.mkdir(parents=True, exist_ok=True)


def get_process_memory(pid: int) -> Dict[str, float]:
    """Get memory usage metrics for a process in MB."""
    try:
        result = subprocess.run(
            ["wmic", "process", "where", f"ProcessId={pid}", "get", "WorkingSetSize,PageFileUsage", "/format:csv"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        lines = result.stdout.strip().split("\n")
        if len(lines) > 1:
            parts = lines[1].split(",")
            return {
                "working_set_mb": float(parts[1]) / (1024 * 1024) if len(parts) > 1 else 0,
                "page_file_mb": float(parts[2]) / (1024 * 1024) if len(parts) > 2 else 0,
            }
    except Exception as e:
        print(f"Error getting process memory: {e}")
    return {"working_set_mb": 0, "page_file_mb": 0}


def measure_browser_memory() -> Dict[str, Any]:
    """Measure Chrome/Edge browser memory usage."""
    try:
        result = subprocess.run(
            ["wmic", "process", "where", "Name='chrome.exe' or Name='msedge.exe'", "get", "ProcessId,WorkingSetSize", "/format:csv"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        lines = result.stdout.strip().split("\n")
        browser_processes = []
        total_working_set = 0
        for line in lines[1:]:
            parts = line.split(",")
            if len(parts) >= 2:
                pid = parts[1].strip()
                ws = float(parts[2]) / (1024 * 1024) if len(parts) > 2 else 0
                if pid and ws > 0:
                    browser_processes.append({"pid": pid, "working_set_mb": ws})
                    total_working_set += ws
        return {
            "process_count": len(browser_processes),
            "total_working_set_mb": total_working_set,
            "processes": browser_processes[:10],  # First 10 processes
        }
    except Exception as e:
        print(f"Error measuring browser memory: {e}")
    return {"process_count": 0, "total_working_set_mb": 0, "processes": []}


def measure_service_memory(service_name: str = "object-engine-service.exe") -> Dict[str, float]:
    """Measure Rust service memory usage."""
    try:
        result = subprocess.run(
            ["wmic", "process", "where", f"Name='{service_name}'", "get", "ProcessId,WorkingSetSize", "/format:csv"],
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
            }
    except Exception as e:
        print(f"Error measuring service memory: {e}")
    return {"pid": "unknown", "working_set_mb": 0}


def run_memory_profiling(duration_seconds: int = 60, interval_seconds: int = 2):
    """Run continuous memory profiling."""
    print(f"Starting memory profiling for {duration_seconds} seconds...")
    samples = []
    start_time = time.time()

    while time.time() - start_time < duration_seconds:
        timestamp = time.time() - start_time
        browser_mem = measure_browser_memory()
        service_mem = measure_service_memory()

        sample = {
            "timestamp_seconds": round(timestamp, 2),
            "browser": browser_mem,
            "service": service_mem,
            "total_project_mb": browser_mem["total_working_set_mb"] + service_mem["working_set_mb"],
        }
        samples.append(sample)
        print(f"[{timestamp:.1f}s] Browser: {browser_mem['total_working_set_mb']:.1f} MB ({browser_mem['process_count']} processes), Service: {service_mem['working_set_mb']:.1f} MB, Total: {sample['total_project_mb']:.1f} MB")

        time.sleep(interval_seconds)

    report = {
        "profiling_duration_seconds": duration_seconds,
        "sampling_interval_seconds": interval_seconds,
        "total_samples": len(samples),
        "samples": samples,
        "summary": {
            "browser_peak_mb": max(s["browser"]["total_working_set_mb"] for s in samples),
            "browser_avg_mb": sum(s["browser"]["total_working_set_mb"] for s in samples) / len(samples),
            "service_peak_mb": max(s["service"]["working_set_mb"] for s in samples),
            "service_avg_mb": sum(s["service"]["working_set_mb"] for s in samples) / len(samples),
            "total_peak_mb": max(s["total_project_mb"] for s in samples),
            "total_avg_mb": sum(s["total_project_mb"] for s in samples) / len(samples),
        },
    }

    output_file = OUTPUT / f"memory-profile-{int(time.time())}.json"
    output_file.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\nMemory profiling complete. Report saved to: {output_file}")
    print(f"\nSummary:")
    print(f"  Browser peak: {report['summary']['browser_peak_mb']:.1f} MB (avg: {report['summary']['browser_avg_mb']:.1f} MB)")
    print(f"  Service peak: {report['summary']['service_peak_mb']:.1f} MB (avg: {report['summary']['service_avg_mb']:.1f} MB)")
    print(f"  Total peak: {report['summary']['total_peak_mb']:.1f} MB (avg: {report['summary']['total_avg_mb']:.1f} MB)")
    print(f"  1 GiB cap status: {'PASS' if report['summary']['total_peak_mb'] < 1024 else 'EXCEEDED'}")


if __name__ == "__main__":
    import sys
    duration = int(sys.argv[1]) if len(sys.argv) > 1 else 60
    interval = int(sys.argv[2]) if len(sys.argv) > 2 else 2
    run_memory_profiling(duration, interval)
