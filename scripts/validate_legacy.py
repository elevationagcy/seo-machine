"""Phase 0: validate the legacy data export and write legacy/data/MANIFEST.json.

Checks, per collection:
  - the file parses and has the expected envelope (collection, count, documents)
  - the declared count matches the number of documents
  - each document has an id and the fields the v2 tool relies on
  - no document is near the artifact's ~190 KB trim threshold (possible silent truncation)
Cross-checks:
  - every asset's clientId exists in clients
  - every asset's keywordId exists in that client's keywords
  - every keyword marked done points at an existing asset
  - every page snapshot's clientId exists

Exit code 0 when there are no errors (warnings are allowed).
Usage: python3 -I scripts/validate_legacy.py [legacy/data]
"""
import hashlib
import json
import os
import sys

DATA = sys.argv[1] if len(sys.argv) > 1 else "legacy/data"
COLLECTIONS = ["clients", "assets", "pages", "metrics", "audits", "settings"]
REQUIRED = {
    "clients": ["name", "industry"],
    "assets": ["clientId", "keyword", "assetType", "final", "history", "status"],
    "pages": ["clientId", "url", "text"],
    "metrics": ["clientId", "kind", "date", "rows"],
    "audits": ["clientId"],
    "settings": [],
}
TRIM_WARN_BYTES = 180_000  # the artifact starts trimming assets at ~190 KB

errors, warnings, manifest = [], [], {"collections": {}}
docs = {}

for col in COLLECTIONS:
    path = os.path.join(DATA, col + ".json")
    if not os.path.exists(path):
        errors.append(f"{col}: file missing ({path})")
        continue
    raw = open(path, "rb").read()
    try:
        env = json.loads(raw)
    except json.JSONDecodeError as e:
        errors.append(f"{col}: not valid JSON ({e})")
        continue
    items = env.get("documents")
    if not isinstance(items, list):
        errors.append(f"{col}: no 'documents' list")
        continue
    if env.get("count") != len(items):
        errors.append(f"{col}: declared count {env.get('count')} but {len(items)} documents")
    ids = [d.get("id") for d in items]
    if len(set(ids)) != len(ids):
        errors.append(f"{col}: duplicate ids")
    largest = 0
    for d in items:
        if not d.get("id"):
            errors.append(f"{col}: a document has no id")
        data = d.get("data")
        if not isinstance(data, dict):
            errors.append(f"{col}/{d.get('id')}: data is not an object")
            continue
        for k in REQUIRED[col]:
            if k not in data:
                errors.append(f"{col}/{d['id']}: missing field '{k}'")
        size = len(json.dumps(data, ensure_ascii=False).encode("utf-8"))
        largest = max(largest, size)
        if size >= TRIM_WARN_BYTES:
            warnings.append(f"{col}/{d['id']}: {size} bytes, close to the artifact's trim threshold; check it is complete")
        if col == "assets" and (data.get("firstDraft") or {}).get("note") == "trimmed to fit storage":
            warnings.append(f"assets/{d['id']}: first draft was trimmed by the artifact to fit storage")
    docs[col] = {d["id"]: d["data"] for d in items if d.get("id") and isinstance(d.get("data"), dict)}
    manifest["collections"][col] = {
        "count": len(items),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "bytes": len(raw),
        "largest_document_bytes": largest,
    }

# cross-references
clients = docs.get("clients", {})
assets = docs.get("assets", {})
for aid, a in assets.items():
    c = clients.get(a.get("clientId"))
    if not c:
        errors.append(f"assets/{aid}: clientId '{a.get('clientId')}' not found in clients")
        continue
    kw_ids = {k.get("id") for k in c.get("keywords") or []}
    if a.get("keywordId") and a["keywordId"] not in kw_ids:
        warnings.append(f"assets/{aid}: keywordId '{a['keywordId']}' not in client keywords (keyword deleted?)")
for cid, c in clients.items():
    for k in c.get("keywords") or []:
        if k.get("status") == "done" and k.get("assetId") and k["assetId"] not in assets:
            warnings.append(f"clients/{cid}: keyword '{k.get('keyword')}' is done but its asset {k['assetId']} is missing")
        if k.get("status") == "queued":
            warnings.append(f"clients/{cid}: keyword '{k.get('keyword')}' is marked queued, but the v2 queue lived only in the browser; treat as new on import")
for pid, p in docs.get("pages", {}).items():
    if p.get("clientId") not in clients:
        errors.append(f"pages/{pid}: clientId '{p.get('clientId')}' not found in clients")

manifest["total_documents"] = sum(v["count"] for v in manifest["collections"].values())
manifest["errors"] = errors
manifest["warnings"] = warnings
with open(os.path.join(DATA, "MANIFEST.json"), "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)

print(f"{'collection':10} {'count':>5} {'largest doc':>12}  sha256")
for col, m in manifest["collections"].items():
    print(f"{col:10} {m['count']:>5} {m['largest_document_bytes']:>11,}B  {m['sha256'][:16]}...")
print(f"total documents: {manifest['total_documents']}")
print(f"errors: {len(errors)}")
for e in errors:
    print("  ERROR", e)
print(f"warnings: {len(warnings)}")
for w in warnings:
    print("  WARN ", w)
sys.exit(1 if errors else 0)
