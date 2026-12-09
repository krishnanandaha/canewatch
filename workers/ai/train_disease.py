"""Train a small disease head on a grouped 80/20 split of labeled leaf photos."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import random
import time

import cv2
import numpy as np
import torch
import torch.nn.functional as F
from safetensors.torch import save_file

from setup_models import PINS
from tuned import CLASS_ORDER, DATASET_LABELS, FEATURE_DIM, PIPELINE, PREVIEW_LABELS, DiseaseHead, embed, head_digest
from worker import InvalidMedia, best_region, display_image, leaf_crop, photo_image, plant_regions, suitable_photo

SEED = 381
ACCEPTED_SUFFIXES = {".jpeg", ".jpg", ".png"}


def photo_hashes(image):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    thumbnail = cv2.resize(gray, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float32)
    coefficients = cv2.dct(thumbnail)[:8, :8].ravel()[1:]
    phash = int.from_bytes(np.packbits(coefficients > np.median(coefficients)).tobytes())
    gradient = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
    dhash = int.from_bytes(np.packbits(gradient[:, 1:] > gradient[:, :-1]).tobytes())
    return phash, dhash


def inventory(root, pinned):
    hashes, rows = [], []
    files = defaultdict(list)
    requested = set(pinned)
    for directory, label in DATASET_LABELS.items():
        for path in sorted((root / directory).iterdir()):
            if not path.is_file() or path.suffix.lower() not in ACCEPTED_SUFFIXES:
                continue
            with path.open("rb") as handle:
                digest = hashlib.file_digest(handle, "sha256").hexdigest()
            files[digest].append((path, label))
    exact_duplicates = conflicts = damaged = 0
    for digest, aliases in files.items():
        if len({label for _, label in aliases}) > 1:
            conflicts += len(aliases)
            continue
        path, label = next(((path, label) for path, label in aliases if path.relative_to(root).as_posix() in requested), aliases[0])
        exact_duplicates += len(aliases) - 1
        try:
            hashes.append(photo_hashes(photo_image(path)))
        except InvalidMedia:
            damaged += 1
            continue
        name = path.relative_to(root).as_posix()
        rows.append({"file": name, "label": label, "sha256": digest,
                     "requestedHoldout": any(alias.relative_to(root).as_posix() in requested for alias, _ in aliases)})
    if sum(row["requestedHoldout"] for row in rows) != len(requested):
        raise ValueError("A requested holdout photo is missing or has a conflicting label")
    if {row["label"] for row in rows} != set(CLASS_ORDER):
        raise ValueError("All five dataset classes are required")
    print(f"Found {len(rows)} distinct photos, {exact_duplicates} exact duplicates, {conflicts} conflicting labels and {damaged} unreadable files.", flush=True)
    parents = list(range(len(rows)))

    def leader(index):
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    for i, (p, d) in enumerate(hashes):
        for j in range(i):
            q, e = hashes[j]
            if (p ^ q).bit_count() <= 8 and (d ^ e).bit_count() <= 12:
                parents[leader(i)] = leader(j)
    groups = defaultdict(list)
    for idx, row in enumerate(rows):
        row["group"] = leader(idx)
        groups[row["group"]].append(row)
    return rows, list(groups.values()), {"exactDuplicatesRemoved": exact_duplicates, "labelConflictsRemoved": conflicts,
                                        "unreadable": damaged, "nearDuplicateGroups": sum(len(group) > 1 for group in groups.values())}


def split_data(rows, groups):
    rng = random.Random(SEED)
    rng.shuffle(groups)
    ordered = sorted(groups, key=len, reverse=True)
    targets = {label: round(size * .2) for label, size in Counter(row["label"] for row in rows).items()}
    held = Counter()
    training = []
    for group in ordered:
        for row in group:
            row["split"] = "train"
        if any(row["requestedHoldout"] for row in group):
            for row in group:
                row["split"] = "test"
                held[row["label"]] += 1
    for group in ordered:
        if group[0]["split"] == "test":
            continue
        counts = Counter(row["label"] for row in group)
        if all(held[label] + count <= targets[label] for label, count in counts.items()):
            for row in group:
                row["split"] = "test"
            held.update(counts)
        else:
            training.append(group)
    folds = [Counter() for _ in range(3)]
    for group in training:
        counts = Counter(row["label"] for row in group)
        fold = min(range(3), key=lambda i: (sum(folds[i][label] * count for label, count in counts.items()), folds[i].total()))
        folds[fold].update(counts)
        for row in group:
            row["fold"] = fold


def extract_features(root, rows, work, batch_size):
    key = hashlib.sha256(json.dumps([
        rows, PIPELINE, PINS["backbone"]["revision"], PINS["plant"]
    ], sort_keys=True).encode()).hexdigest()
    path = work / "features.npy"
    progress = work / "feature-progress.json"
    previous = json.loads(progress.read_text()) if progress.exists() and path.exists() else {}
    offset = previous.get("nextRow", 0) if previous.get("key") == key else 0
    matrix = np.lib.format.open_memmap(path, mode="r+" if offset else "w+", dtype=np.float32, shape=(len(rows), FEATURE_DIM))
    print(f"Extracting features for {len(rows)} photos (starting at {offset})", flush=True)
    for start in range(offset, len(rows), batch_size):
        end = min(start + batch_size, len(rows))
        images, indices = [], []
        for i in range(start, end):
            image = photo_image(root / rows[i]["file"])
            if suitable_photo(image, display_image(image)):
                images.append(image)
                indices.append(i)
        crops, localized = [], []
        if images:
            predictions = plant_regions(images, tuned=True)
            for index, image, detection in zip(indices, images, predictions, strict=True):
                region = best_region(image, detection)
                if region:
                    localized.append(index)
                    crops.append(leaf_crop(image, region[1]))
        matrix[start:end] = 0
        if crops:
            matrix[localized] = embed(crops).numpy()
        matrix.flush()
        temporary = progress.with_suffix(".tmp")
        temporary.write_text(json.dumps({"key": key, "nextRow": end}))
        temporary.replace(progress)
        if start == 0 or end == len(rows) or start // 100 != end // 100:
            print(f"Features {end}/{len(rows)}", flush=True)
    return torch.tensor(matrix)


def fit_head(x, y, seed):
    generator = torch.Generator().manual_seed(seed)
    torch.manual_seed(seed)
    head = DiseaseHead()
    head.center.copy_(x.mean(0))
    head.scale.copy_(x.std(0).clamp_min(.01))
    optimizer = torch.optim.AdamW(head.parameters(), lr=.0015, weight_decay=.04)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=40)
    for _ in range(40):
        for batch in torch.randperm(len(x), generator=generator).split(64):
            loss = F.cross_entropy(head(x[batch]), y[batch], label_smoothing=.025)
            optimizer.zero_grad()
            loss.backward()
            optimizer.step()
        schedule.step()
    return head.eval()


def calibrate(logits, targets):
    temperatures = torch.linspace(.5, 3, 51)
    temperature = float(min(temperatures, key=lambda value: F.cross_entropy(logits / value, targets)))
    confidence, prediction = (logits / temperature).softmax(1).max(1)
    thresholds = {}
    for label in PREVIEW_LABELS:
        index = CLASS_ORDER.index(label)
        acceptable = []
        for threshold in torch.cat([torch.linspace(.5, .95, 46), torch.tensor([.97, .98, .99])]):
            matches = (prediction == index) & (confidence >= threshold)
            total = int(matches.sum())
            if total >= 20 and float((targets[matches] == index).float().mean()) >= .9:
                acceptable.append((total, float(threshold)))
        thresholds[label] = round(max(acceptable, key=lambda item: (item[0], -item[1]))[1], 2) if acceptable else 1
    return temperature, thresholds


@torch.inference_mode()
def score_holdout(head, features, rows, temperature, thresholds):
    results = []
    for offset in range(0, len(rows), 128):
        images = features[offset:offset + 128]
        conf, idx = (head(images) / temperature).softmax(1).max(1)
        for row, score, index, localized in zip(rows[offset:offset + 128], conf, idx, images.ne(0).any(1), strict=True):
            raw = CLASS_ORDER[int(index)] if localized else None
            used = raw if raw in thresholds and float(score) >= thresholds[raw] else "inconclusive"
            results.append({**row, "prediction": used, "rawPrediction": raw, "score": float(score) if localized else None})
    return results


def metrics(results, prediction_key):
    matrix = Counter((row["label"], row[prediction_key] or "inconclusive") for row in results)
    scores = {}
    for label in CLASS_ORDER:
        true = matrix[label, label]
        actual = sum(count for (truth, _), count in matrix.items() if truth == label)
        predicted = sum(count for (_, guess), count in matrix.items() if guess == label)
        scores[label] = {"count": actual, "called": predicted, "correct": true, "precision": true / predicted if predicted else None,
                         "recall": true / actual if actual else None, "f1": 2 * true / (actual + predicted) if actual + predicted else None}
    return {"byClass": scores, "confusion": [{"actual": a, "predicted": p, "count": n} for (a, p), n in sorted(matrix.items())],
            "accuracy": sum(matrix[label, label] for label in CLASS_ORDER) / len(results)}


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--images", required=True, type=Path)
    args.add_argument("--work", required=True, type=Path)
    args.add_argument("--holdout-photo", action="append", default=[], help="Path relative to the dataset root, reserved for held-out testing")
    args.add_argument("--batch-size", type=int, default=12)
    options = args.parse_args()
    if not 1 <= options.batch_size <= 32:
        args.error("--batch-size must be between 1 and 32")
    started = time.monotonic()
    torch.set_num_threads(2)
    cv2.setNumThreads(1)
    work = options.work
    work.mkdir(parents=True, exist_ok=True)
    rows, groups, inventory_info = inventory(options.images, options.holdout_photo)
    split_data(rows, groups)
    counts = {split: dict(Counter(row["label"] for row in rows if row["split"] == split)) for split in ["train", "test"]}
    (work / "split.json").write_text(json.dumps({"seed": SEED, "counts": counts, **inventory_info, "photos": rows}, indent=2))
    print(json.dumps(counts), flush=True)
    features = extract_features(options.images, rows, work, options.batch_size)
    targets = torch.tensor([CLASS_ORDER.index(row["label"]) for row in rows])
    fold_ids = torch.tensor([row.get("fold", -1) for row in rows])
    train = (fold_ids >= 0) & features.ne(0).any(1)
    test = fold_ids < 0
    oof = torch.empty((len(rows), len(CLASS_ORDER)))
    for fold in range(3):
        fitting, scoring = train & (fold_ids != fold), train & (fold_ids == fold)
        model = fit_head(features[fitting], targets[fitting], SEED + fold)
        with torch.inference_mode():
            oof[scoring] = model(features[scoring])
        print(f"Calibrated fold {fold + 1}/3", flush=True)
    temp, thresholds = calibrate(oof[train], targets[train])
    print(f"Frozen score thresholds {thresholds}, temperature {temp:.2f}", flush=True)
    head = fit_head(features[train], targets[train], SEED)
    weights = work / "head.safetensors"
    save_file(head.state_dict(), weights)
    report = score_holdout(head, features[test], [row for row in rows if row["split"] == "test"], temp, thresholds)
    summary = {"counts": counts, **inventory_info, "fitImages": int(train.sum()),
               "testWithRegion": sum(row["score"] is not None for row in report),
               "accepted": sum(row["prediction"] != "inconclusive" for row in report),
               "scores": metrics(report, "prediction"), "rawScores": metrics(report, "rawPrediction"),
               "seconds": round(time.monotonic() - started, 1)}
    (work / "metrics.json").write_text(json.dumps({**summary, "testResults": report}, indent=2))
    (work / "manifest.json").write_text(json.dumps({
        "pipeline": PIPELINE, "classOrder": CLASS_ORDER, "backboneRevision": PINS["backbone"]["revision"],
        "plantRevision": PINS["plant"]["revision"], "weightsSha256": head_digest(weights), "temperature": temp,
        "thresholds": thresholds, "splitSha256": head_digest(work / "split.json"),
        "metricsSha256": head_digest(work / "metrics.json"), "seed": SEED
    }, indent=2))
    print(json.dumps(summary), flush=True)


if __name__ == "__main__":
    main()
