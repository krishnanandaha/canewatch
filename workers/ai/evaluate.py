"""Evaluate the photo pipeline on a labeled CSV supplied by the operator."""
import argparse
from collections import Counter
import csv
import hashlib
import json
from pathlib import Path
import statistics
import tempfile
from time import monotonic

import torch

from worker import InvalidMedia, check_weights, photo


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path, help="CSV with path, label and optional group columns")
    args = parser.parse_args()
    labels = ["healthy", "smut", "yellow_leaf_disease"]
    torch.set_num_threads(3)
    check_weights(["plant", "disease"])
    rows, digests = [], set()
    duplicates = 0
    with args.manifest.open(newline="", encoding="utf-8-sig") as handle, tempfile.TemporaryDirectory() as scratch:
        for entry in csv.DictReader(handle):
            path = (args.manifest.parent / entry["path"]).resolve(strict=True)
            expected = entry["label"]
            if expected not in [*labels, "out_of_scope", "unsuitable"]:
                raise ValueError(f"Unsupported evaluation label: {expected}")
            with path.open("rb") as file:
                digest = hashlib.file_digest(file, "sha256").hexdigest()
            if digest in digests:
                duplicates += 1
                continue
            digests.add(digest)
            start = monotonic()
            try:
                result = photo("disease", path, Path(scratch), labels)
                prediction, reason, localized = result["label"], result["reasonCode"], bool(result["plantRegion"])
            except InvalidMedia:
                prediction, reason, localized = None, "FAILED_VALIDATION", False
            rows.append({"expected": expected, "predicted": prediction or "abstained", "reason": reason,
                         "localized": localized, "group": entry.get("group") or None, "ms": round((monotonic() - start) * 1000)})
    matrix = Counter((row["expected"], row["predicted"]) for row in rows)
    count = len(rows)
    if not count:
        raise ValueError("The manifest contains no evaluable photos")
    scores = {}
    for label in labels:
        true_positives = matrix[label, label]
        expected = sum(n for (truth, _), n in matrix.items() if truth == label)
        predicted = sum(n for (_, prediction), n in matrix.items() if prediction == label)
        scores[label] = {"support": expected, "precision": true_positives / predicted if predicted else None,
                         "recall": true_positives / expected if expected else None,
                         "f1": 2 * true_positives / (expected + predicted) if expected + predicted else None}
    print(json.dumps({
        "images": count, "exactDuplicates": duplicates, "scores": scores,
        "confusionMatrix": [{"expected": truth, "predicted": prediction, "count": n} for (truth, prediction), n in sorted(matrix.items())],
        "abstentionRate": sum(row["predicted"] == "abstained" for row in rows) / count,
        "falseHealthy": sum(row["predicted"] == "healthy" and row["expected"] != "healthy" for row in rows),
        "localized": sum(row["localized"] for row in rows),
        "medianMs": statistics.median(row["ms"] for row in rows),
        "sampleResults": rows,
    }, indent=2))


if __name__ == "__main__":
    main()
