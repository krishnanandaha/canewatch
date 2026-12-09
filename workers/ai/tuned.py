"""Frozen ImageNet MobileNetV3 with a dataset-trained disease head."""
import json
from functools import lru_cache
from hashlib import file_digest, sha256

import cv2
import numpy as np
import torch
from torch import nn

from setup_models import MODELS, PINS, verified

DATASET_LABELS = {"Healthy": "healthy", "Mosaic": "mosaic", "RedRot": "red_rot", "Rust": "rust", "Yellow": "yellow"}
CLASS_ORDER = list(DATASET_LABELS.values())
FEATURE_DIM = 1920
PIPELINE = "mobilenet-v3-leaf320-input224-v1"
BUNDLE = MODELS / "tuned"


@lru_cache(maxsize=1)
def backbone():
    import timm
    from safetensors.torch import load_file

    name, expected = next(iter(PINS["backbone"]["files"].items()))
    weights = MODELS / "backbone" / name
    if not verified(weights, expected):
        raise ValueError("Missing or invalid MobileNetV3 backbone")
    model = timm.create_model("mobilenetv3_large_100", pretrained=False)
    model.load_state_dict(load_file(weights))
    return model.requires_grad_(False).eval().to(memory_format=torch.channels_last)


@torch.inference_mode()
def embed(crops):
    pixels = [cv2.cvtColor(cv2.resize(crop, (224, 224), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
              for crop in crops]
    inputs = torch.from_numpy(np.stack(pixels)).float().div_(255)
    inputs.sub_(torch.tensor([0.485, 0.456, 0.406])).div_(torch.tensor([0.229, 0.224, 0.225]))
    maps = backbone().forward_features(inputs.permute(0, 3, 1, 2)).flatten(2)
    means = maps.mean(2)
    salient = maps.topk(4, dim=2).values.mean(2)
    return torch.cat([means, salient], dim=1)


class DiseaseHead(nn.Module):
    def __init__(self):
        super().__init__()
        self.register_buffer("center", torch.zeros(FEATURE_DIM))
        self.register_buffer("scale", torch.ones(FEATURE_DIM))
        self.layers = nn.Sequential(nn.Linear(FEATURE_DIM, 192), nn.GELU(), nn.Dropout(.3), nn.Linear(192, len(CLASS_ORDER)))

    def forward(self, features):
        return self.layers((features - self.center) / self.scale)


@lru_cache(maxsize=1)
def load_tuned():
    from safetensors.torch import load_file

    manifest_bytes = (BUNDLE / "manifest.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    thresholds = manifest["thresholds"]
    weights = BUNDLE / "head.safetensors"
    if (manifest["pipeline"] != PIPELINE or manifest["classOrder"] != CLASS_ORDER
            or manifest["backboneRevision"] != PINS["backbone"]["revision"]
            or manifest["plantRevision"] != PINS["plant"]["revision"]
            or not verified(weights, manifest["weightsSha256"])
            or not thresholds or set(thresholds) - set(CLASS_ORDER)
            or not all(0 < value <= 1 for value in thresholds.values())
            or not 0.1 <= manifest["temperature"] <= 10):
        raise ValueError("Incompatible tuned disease model manifest")
    version = f"{PINS['plant']['revision']}+{PINS['backbone']['revision']}+{sha256(manifest_bytes).hexdigest()[:16]}"
    model = DiseaseHead()
    model.load_state_dict(load_file(weights))
    backbone()
    return model.eval(), manifest, version


@torch.inference_mode()
def classify(crop):
    model, manifest, _ = load_tuned()
    scores = (model(embed([crop])) / manifest["temperature"]).softmax(1)[0]
    score, index = scores.max(0)
    label = CLASS_ORDER[index.item()]
    thresholds = manifest["thresholds"]
    return label if label in thresholds else None, score.item(), thresholds


def head_digest(path):
    with path.open("rb") as handle:
        return file_digest(handle, "sha256").hexdigest()
