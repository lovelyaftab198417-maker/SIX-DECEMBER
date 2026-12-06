"""Audit six object tracks plus the shared Blender review gate.

Commands:
    python lab/reference_lab.py audit
    python lab/reference_lab.py review green-suit-person

The audit checks artifacts and provenance fields; it does not judge visual quality.
"""

import argparse
import hashlib
import json
import os
import shutil
import struct
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MANIFEST = Path(__file__).with_name("reference_tracks.json")
STANDARD_GLB_BUDGET = 50_000_000


def resolve_path(value):
    if not value:
        return None
    path = Path(value)
    return path if path.is_absolute() else ROOT / path


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def read_glb(path):
    with path.open("rb") as stream:
        header = stream.read(20)
        if len(header) != 20 or header[:4] != b"glTF" or struct.unpack_from("<I", header, 4)[0] != 2:
            raise ValueError("invalid GLB v2 header")
        total = struct.unpack_from("<I", header, 8)[0]
        chunk_size = struct.unpack_from("<I", header, 12)[0]
        if total != path.stat().st_size or header[16:20] != b"JSON" or chunk_size > total - 20:
            raise ValueError("invalid GLB length or JSON chunk")
        document = json.loads(stream.read(chunk_size))
    return document.get("asset", {}).get("extras", {}).get("objectScale", {})


def audit_track(track):
    result = {"id": track["id"], "kind": track["kind"], "checks": {}, "issues": []}
    source = resolve_path(track.get("source"))
    if source and source.is_file():
        actual = sha256(source)
        result["checks"]["source"] = "verified" if actual == track.get("source_sha256") else "hash_mismatch"
        result["source_sha256"] = actual
        if actual != track.get("source_sha256"):
            result["issues"].append("Source hash differs from the registered original")
    else:
        result["checks"]["source"] = "missing"
        result["issues"].append("Exact local source and hash needed")

    glb = resolve_path(track.get("glb"))
    scale = {}
    if glb and glb.is_file():
        try:
            scale = read_glb(glb)
            result["checks"]["glb"] = "verified_structure"
            result["glb_bytes"] = glb.stat().st_size
            result["checks"]["standard_size"] = (
                "within_budget" if result["glb_bytes"] <= STANDARD_GLB_BUDGET else "over_budget"
            )
            if result["checks"]["standard_size"] == "over_budget":
                result["issues"].append("GLB exceeds the 50 MB standard delivery target; preserve as high-detail export")
        except (ValueError, json.JSONDecodeError) as error:
            result["checks"]["glb"] = "invalid"
            result["checks"]["standard_size"] = "unknown"
            result["issues"].append(str(error))
    else:
        result["checks"]["glb"] = "missing"
        result["checks"]["standard_size"] = "unknown"
        result["issues"].append("Reconstruction GLB needed")

    blend = resolve_path(track.get("blend"))
    report = resolve_path(track.get("blender_report"))
    if blend and blend.is_file() and report and report.is_file():
        try:
            data = json.loads(report.read_text(encoding="utf-8"))
            same_glb = glb and Path(data["input_glb"]).resolve() == glb.resolve()
            dimensions = data.get("world_dimensions", [])
            if same_glb and len(dimensions) == 3 and all(isinstance(x, (int, float)) and x > 0 for x in dimensions):
                result["checks"]["blender"] = "measured"
                result["blender_dimensions"] = dimensions
                result["scene_units"] = data.get("scene_units")
            else:
                result["checks"]["blender"] = "report_mismatch"
                result["issues"].append("Blender report does not match the registered GLB or dimensions")
        except (OSError, ValueError, KeyError) as error:
            result["checks"]["blender"] = "invalid_report"
            result["issues"].append(f"Blender report invalid: {error}")
    else:
        result["checks"]["blender"] = "missing"
        result["issues"].append("Blender scene and measurement report needed")

    length = track.get("known_length_metres")
    if length is not None and (not isinstance(length, (int, float)) or length <= 0):
        result["checks"]["metric_scale"] = "invalid_reference"
        result["issues"].append("Known length must be positive metres")
    elif length is None:
        result["checks"]["metric_scale"] = "unknown"
    elif scale.get("scaleMethod") == "known_reference_length" and scale.get("metresPerModelUnit"):
        result["checks"]["metric_scale"] = "reference_recorded"
    else:
        result["checks"]["metric_scale"] = "unverified"
        result["issues"].append("GLB has no validated reference scale")

    result["review_ready"] = all(result["checks"][name] == expected for name, expected in
        (("source", "verified"), ("glb", "verified_structure"), ("blender", "measured")))
    result["checks"]["visual_review"] = track.get("visual_review", "pending")
    result["acceptance"] = "pending_visual_and_scale_review" if result["review_ready"] else "pending_inputs_or_artifacts"
    return result


def load_tracks(path):
    manifest = json.loads(path.read_text(encoding="utf-8"))
    if manifest.get("schema_version") != 1 or len(manifest.get("tracks", [])) != 6:
        raise ValueError("Expected schema version 1 with exactly six tracks")
    ids = [item["id"] for item in manifest["tracks"]]
    if len(set(ids)) != 6:
        raise ValueError("Track IDs must be unique")
    return manifest["tracks"]


def blender_binary():
    named = os.environ.get("BLENDER_BIN") or shutil.which("blender")
    if named:
        return named
    windows = Path("C:/Program Files/Blender Foundation/Blender 5.2/blender.exe")
    if windows.is_file():
        return str(windows)
    raise FileNotFoundError("Set BLENDER_BIN to an installed Blender executable")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    commands = parser.add_subparsers(dest="command", required=True)
    audit = commands.add_parser("audit", help="Check all six tracks and the shared Blender gate")
    audit.add_argument("--output", type=Path, help="Optional JSON report path")
    review = commands.add_parser("review", help="Import one registered GLB into Blender")
    review.add_argument("track_id")
    args = parser.parse_args()
    tracks = load_tracks(args.manifest)
    if args.command == "audit":
        rows = [audit_track(item) for item in tracks]
        result = {"schema_version": 1, "tracks": rows,
                  "shared_blender_gate": {"measured_tracks": sum(row["checks"]["blender"] == "measured" for row in rows),
                                           "required_tracks": len(rows)},
                  "review_ready_tracks": sum(row["review_ready"] for row in rows),
                  "limits": "Artifact audit only; visual accuracy, rights, and real-world scale require separate review."}
        payload = json.dumps(result, indent=2)
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(payload + "\n", encoding="utf-8")
        print(payload)
        return
    track = next((item for item in tracks if item["id"] == args.track_id), None)
    if track is None:
        parser.error(f"Unknown track: {args.track_id}")
    glb = resolve_path(track.get("glb"))
    if not glb or not glb.is_file():
        parser.error("This track needs a registered GLB before Blender review")
    output = ROOT / "outputs" / "reference-lab" / track["id"]
    output.mkdir(parents=True, exist_ok=True)
    command = [blender_binary(), "-b", "--python", str(ROOT / "scripts" / "blender_measure_glb.py"),
               "--", str(glb), str(output / "review.blend"), str(output / "measurement.json")]
    subprocess.run(command, check=True)
    print(json.dumps({"track": track["id"], "blend": str(output / "review.blend"),
                      "report": str(output / "measurement.json")}))


if __name__ == "__main__":
    main()
