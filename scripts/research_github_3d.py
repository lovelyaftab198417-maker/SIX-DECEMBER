"""Collect public GitHub repository search metadata for the object lab review.

Search results are leads, not acceptance evidence. Run with network access:
    python scripts/research_github_3d.py
"""
import json
import time
import urllib.parse
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs" / "github-3d-research"
QUERIES = [
    "3D model",
    "image to 3d reconstruction",
    "single image 3d reconstruction",
    "multi view 3d reconstruction",
    "blender automation python",
    "photogrammetry 3d reconstruction",
    "parametric CAD python",
    "3d texture material generation",
]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    collected = {}
    for index, query in enumerate(QUERIES):
        params = urllib.parse.urlencode({"q": query, "per_page": 100, "page": 1})
        request = urllib.request.Request(
            "https://api.github.com/search/repositories?" + params,
            headers={"User-Agent": "ObjectLabResearch", "Accept": "application/vnd.github+json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                body = json.load(response)
                remaining = response.headers.get("X-RateLimit-Remaining")
        except urllib.error.HTTPError as error:
            print(f"Stopped at {query}: HTTP {error.code}; saved completed queries", flush=True)
            break
        rows = []
        for item in body["items"]:
            rows.append({
                "full_name": item["full_name"], "html_url": item["html_url"],
                "description": item.get("description"), "stars": item["stargazers_count"],
                "forks": item["forks_count"], "updated_at": item["updated_at"],
                "pushed_at": item["pushed_at"], "archived": item["archived"],
                "license": (item.get("license") or {}).get("spdx_id"),
                "topics": item.get("topics", []), "language": item.get("language"),
            })
        collected[query] = {
            "total_count": body["total_count"],
            "incomplete_results": body.get("incomplete_results", False),
            "returned": len(rows), "items": rows,
        }
        print(f"{index + 1}/{len(QUERIES)} {query}: {len(rows)} of {body['total_count']}; remaining={remaining}", flush=True)
        (OUT / "search-sample.json").write_text(json.dumps({
            "fetched_at_utc": datetime.now(timezone.utc).isoformat(),
            "method": "First 100 relevance-ranked public repositories per completed query; GitHub search is capped and not exhaustive.",
            "queries": collected,
        }, indent=2), encoding="utf-8")
        if index + 1 < len(QUERIES):
            time.sleep(7)
    output = {
        "fetched_at_utc": datetime.now(timezone.utc).isoformat(),
        "method": "First 100 relevance-ranked public repositories per query; GitHub search is capped and not exhaustive.",
        "queries": collected,
    }
    path = OUT / "search-sample.json"
    path.write_text(json.dumps(output, indent=2), encoding="utf-8")
    print(path)


if __name__ == "__main__":
    main()
