"""Convert artifact db_query dumps (one JSON object per line) into legacy/data/<collection>.json.
Each line may be prefixed by a short notice; we take the JSON object that starts at the first '{'.
Usage: python3 -I import_artifact_dump.py <collection> <dumpfile> <outdir>"""
import json, sys
col, src, outdir = sys.argv[1], sys.argv[2], sys.argv[3]
docs = []
with open(src, encoding="utf-8") as f:
    for line in f:
        line = line.strip()
        if not line: continue
        i = line.find("{")
        if i < 0: continue
        try:
            obj = json.loads(line[i:])
        except json.JSONDecodeError as e:
            # try last '{' chain: notice may itself contain a brace-free prefix only, so report
            print(f"BAD LINE in {col}: {e}", file=sys.stderr); continue
        if "id" in obj and "data" in obj:
            docs.append({"id": obj["id"], "version": obj.get("version"), "updatedAt": obj.get("updatedAt"), "data": obj["data"]})
docs.sort(key=lambda d: d["id"])
with open(f"{outdir}/{col}.json", "w", encoding="utf-8") as f:
    json.dump({"collection": col, "exportedAt": "2026-12-15", "source": "artifact 687cf30a-b29d-41ed-a27c-856ce95204dc", "count": len(docs), "documents": docs}, f, ensure_ascii=False, indent=1)
print(col, len(docs))
