"""Local, version 1 JSON worker for uploaded photos and video."""
from functools import lru_cache
import json
import os
from pathlib import Path
import sys

os.environ.setdefault("YOLO_CONFIG_DIR", str(Path.cwd() / ".data" / "yolo"))
os.environ["YOLO_AUTOINSTALL"] = "false"
os.environ.setdefault("HF_HUB_OFFLINE", "1")

from setup_models import MODELS, PINS, verified


class InvalidMedia(Exception):
    pass


class ModelUnavailable(Exception):
    pass


def check_weights(names):
    for name in names:
        for filename, digest in PINS[name]["files"].items():
            if not verified(MODELS / name / filename, digest):
                raise ModelUnavailable(f"Missing or invalid {name} artifact")


@lru_cache(maxsize=2)
def yolo(name):
    from ultralytics import YOLO

    filename = next(iter(PINS[name]["files"]))
    return YOLO(str(MODELS / name / filename), task="detect")


@lru_cache(maxsize=1)
def classifier():
    import timm
    from safetensors.torch import load_file

    path = MODELS / "disease"
    config = json.loads((path / "config.json").read_text())
    if config["label_names"] != PINS["disease"]["classOrder"]:
        raise ModelUnavailable("Unexpected disease class order")
    model = timm.create_model(config["architecture"], num_classes=config["num_classes"], pretrained=False)
    model.load_state_dict(load_file(path / "model.safetensors"))
    settings = config["pretrained_cfg"]
    transform = timm.data.create_transform(**{key: settings[key] for key in (
        "input_size", "interpolation", "crop_pct", "crop_mode", "mean", "std"
    )})
    return model.eval(), transform


def photo_image(path):
    import cv2
    from PIL import Image, UnidentifiedImageError

    try:
        with Image.open(path, formats=["JPEG", "PNG"]) as meta:
            if not 0 < meta.width * meta.height <= 20_000_000:
                raise InvalidMedia("Photos must be 20 megapixels or smaller.")
            orientation = meta.getexif().get(274, 1)
            meta.verify()
    except (OSError, SyntaxError, ValueError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        raise InvalidMedia("The photo is corrupted or exceeds the decoded size limit.") from exc
    image = cv2.imread(str(path), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    if image is None:
        raise InvalidMedia("The photo could not be decoded.")
    if orientation in (2, 4):
        image = cv2.flip(image, 1 if orientation == 2 else 0)
    elif orientation in (3, 6, 8):
        image = cv2.rotate(image, {3: cv2.ROTATE_180, 6: cv2.ROTATE_90_CLOCKWISE, 8: cv2.ROTATE_90_COUNTERCLOCKWISE}[orientation])
    elif orientation in (5, 7):
        image = cv2.transpose(image)
        if orientation == 7:
            image = cv2.flip(image, -1)
    return image


def box_coordinates(box, width, height):
    x1, y1, x2, y2 = box
    return [
        min(width, max(0, round(x1))), min(height, max(0, round(y1))),
        min(width, max(0, round(x2))), min(height, max(0, round(y2))),
    ]


def photo(kind, path, output, enabled):
    import cv2
    import torch
    from PIL import Image

    image = photo_image(path)
    height, width = image.shape[:2]
    preview = "preview.jpg"
    scale = min(1, 1600 / max(width, height))
    display = cv2.resize(image, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA)
    if not cv2.imwrite(str(output / preview), display):
        raise OSError("Could not encode photo preview")

    summary = {"outcome": "inconclusive", "reasonCode": "NO_PLANT_DETECTED", "plantRegion": None, "previewFile": preview}
    if kind == "disease":
        summary.update(label=None, score=None)
    quality = cv2.cvtColor(display, cv2.COLOR_BGR2GRAY)
    quality_scale = min(1, 448 / max(quality.shape))
    quality = cv2.resize(quality, (max(1, round(quality.shape[1] * quality_scale)),
                                   max(1, round(quality.shape[0] * quality_scale))), interpolation=cv2.INTER_AREA)
    if min(width, height) < 96 or cv2.Laplacian(quality, cv2.CV_64F).var() < 18:
        summary["reasonCode"] = "UNSUITABLE_IMAGE"
        return summary

    pin = PINS["plant"]
    predictions = yolo("plant").predict(image, conf=pin["confidence"], imgsz=640, device="cpu", verbose=False)[0].boxes
    candidates = []
    for row, confidence in zip(predictions.xyxy.tolist(), predictions.conf.tolist()):
        x1, y1, x2, y2 = box_coordinates(row, width, height)
        if min(x2 - x1, y2 - y1) >= pin["minSide"]:
            candidates.append((confidence, (x2 - x1) * (y2 - y1), (x1, y1, x2, y2)))
    if not candidates:
        return summary

    confidence, _, (x1, y1, x2, y2) = max(candidates)
    summary.update(plantRegion={"score": confidence, "box": [x1 / width, y1 / height, x2 / width, y2 / height]}, reasonCode=None)
    if kind == "crop":
        return {**summary, "outcome": "detected"}
    dx, dy = round((x2 - x1) * pin["cropPadding"]), round((y2 - y1) * pin["cropPadding"])
    crop = image[max(0, y1 - dy):min(height, y2 + dy), max(0, x1 - dx):min(width, x2 + dx)]
    image_rgb = Image.fromarray(cv2.cvtColor(crop, cv2.COLOR_BGR2RGB))
    model, transform = classifier()
    with torch.inference_mode():
        probabilities = model(transform(image_rgb).unsqueeze(0)).softmax(-1)[0]
    score, index = probabilities.max(dim=0)
    label = {5: "healthy", 8: "smut", 9: "yellow_leaf_disease"}.get(index.item())
    summary["score"] = score.item()
    if not label or label not in enabled:
        return {**summary, "reasonCode": "UNSUPPORTED_CLASS"}
    if score.item() < PINS["disease"]["thresholds"][label]:
        return {**summary, "reasonCode": "LOW_CONFIDENCE"}
    return {**summary, "outcome": "healthy" if label == "healthy" else "disease_detected", "label": label}


def elephant_id(model):
    match = [index for index, name in model.names.items() if name == "elephant"]
    if len(match) != 1:
        raise ModelUnavailable("The pinned detector has no unique elephant class")
    return match[0]


def video(path, output):
    from fractions import Fraction
    import av
    import cv2

    first_detection = None
    samples = {}
    threshold = PINS["elephant"]["confidence"]
    try:
        source = av.open(str(path), mode="r", format="mov")
    except (av.FFmpegError, OSError) as exc:
        raise InvalidMedia("The MP4 could not be decoded.") from exc
    with source:
        if not source.streams.video:
            raise InvalidMedia("The MP4 has no video stream.")
        stream = source.streams.video[0]
        if not 0 < stream.width * stream.height <= 1920 * 1080:
            raise InvalidMedia("Video frames must be 1080p or smaller.")
        if stream.duration is not None and stream.duration * stream.time_base > 300:
            raise InvalidMedia("Video must be five minutes or shorter.")
        rate = stream.average_rate or Fraction(30)
        time_base = Fraction(1, 90_000)
        model = yolo("elephant")
        target_class = elephant_id(model)
        filename = "annotated.mp4"
        first_pts, previous_pts, last_encoded_pts, duration_ms = None, None, -1, 0
        with av.open(str(output / filename), mode="w", options={"movflags": "+faststart"}) as target:
            encoder = None
            rotations = {90: cv2.ROTATE_90_COUNTERCLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_CLOCKWISE}
            frames = source.decode(stream)
            while True:
                try:
                    frame = next(frames)
                except StopIteration:
                    break
                except av.FFmpegError as exc:
                    raise InvalidMedia("The MP4 contains a damaged frame.") from exc
                if frame.is_corrupt or frame.width != stream.width or frame.height != stream.height:
                    raise InvalidMedia("The MP4 contains a damaged frame or changes resolution.")
                if frame.pts is None:
                    raise InvalidMedia("The MP4 has a frame without a presentation timestamp.")
                pts = frame.pts * frame.time_base
                first_pts = pts if first_pts is None else first_pts
                time_ms = round((pts - first_pts) * 1000)
                if previous_pts is not None and pts < previous_pts:
                    raise InvalidMedia("The MP4 has unordered presentation timestamps.")
                previous_pts = pts
                length = frame.duration * frame.time_base if frame.duration else 1 / rate
                duration_ms = round(time_ms + length * 1000)
                if duration_ms > 300_000:
                    raise InvalidMedia("Video must be five minutes or shorter.")
                image = frame.to_ndarray(format="bgr24")
                rotation = rotations.get(frame.rotation % 360)
                if rotation is not None:
                    image = cv2.rotate(image, rotation)
                height, width = image.shape[:2]
                if encoder is None:
                    encoder = target.add_stream("libx264", rate=rate, options={"preset": "veryfast", "crf": "23"})
                    encoder.width, encoder.height = width + width % 2, height + height % 2
                    encoder.pix_fmt = "yuv420p"
                    encoder.codec_context.time_base = time_base
                elif (encoder.width, encoder.height) != (width + width % 2, height + height % 2):
                    raise InvalidMedia("The MP4 changes display orientation.")
                boxes = model.predict(image, classes=[target_class], conf=threshold, iou=PINS["elephant"]["iou"],
                                      device="cpu", imgsz=640, verbose=False)[0].boxes
                for row, confidence in zip(boxes.xyxy.tolist(), boxes.conf.tolist()):
                    x1, y1, x2, y2 = box_coordinates(row, width, height)
                    if x2 <= x1 or y2 <= y1:
                        continue
                    cv2.rectangle(image, (x1, y1), (min(x2, width - 1), min(y2, height - 1)), (60, 225, 244), 3)
                    cv2.putText(image, f"Elephant {confidence:.0%}", (x1, max(22, y1 - 6)),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.65, (60, 225, 244), 2, cv2.LINE_AA)
                    first_detection = time_ms if first_detection is None else first_detection
                    bucket = time_ms // 5000
                    if confidence > samples.get(bucket, {"score": 0})["score"]:
                        samples[bucket] = {"timeMs": time_ms, "score": confidence,
                                           "box": [x1 / width, y1 / height, x2 / width, y2 / height]}
                if width % 2 or height % 2:
                    image = cv2.copyMakeBorder(image, 0, height % 2, 0, width % 2, cv2.BORDER_REPLICATE)
                annotated = av.VideoFrame.from_ndarray(image, format="bgr24")
                annotated.pts = max(round((pts - first_pts) / time_base), last_encoded_pts + 1)
                last_encoded_pts = annotated.pts
                annotated.time_base = time_base
                annotated.duration = max(1, round(length / time_base))
                for packet in encoder.encode(annotated):
                    target.mux(packet)
            if encoder is None:
                raise InvalidMedia("The MP4 has no decodable video frames.")
            for packet in encoder.encode():
                target.mux(packet)
    with av.open(str(output / filename)) as encoded:
        if not encoded.streams.video or encoded.streams.video[0].codec_context.name != "h264":
            raise RuntimeError("Annotated MP4 failed verification")
    return {"detected": first_detection is not None, "firstDetectionMs": first_detection, "durationMs": duration_ms,
            "annotatedFile": filename, "confidenceThreshold": threshold, "samples": list(samples.values())[:60]}


def plant_classes():
    mapping = yolo("plant").names
    if set(mapping.values()) != {"healthy", "diseased"}:
        raise ModelUnavailable("Unexpected plant detector class map")
    return mapping


def probe():
    ready = {}
    for name, load in (("plant", plant_classes),
                       ("elephant", lambda: elephant_id(yolo("elephant"))),
                       ("disease", lambda: bool(classifier()))):
        try:
            check_weights([name])
            ready[name] = {"ready": True, "check": load()}
        except Exception as exc:
            print(f"{name}: {type(exc).__name__}: {str(exc)[:180]}", file=sys.stderr)
            ready[name] = {"ready": False}
    print(json.dumps(ready))


def main():
    import torch

    torch.set_num_threads(min(3, os.cpu_count() or 1))
    if sys.argv[1] == "--probe":
        probe()
        return
    request_path = Path(sys.argv[1]).resolve(strict=True)
    staged = Path(os.environ["SUGARCANE_DATA_ROOT"]).resolve(strict=True)
    request_path.relative_to(staged / "staging")
    request = json.loads(request_path.read_text())
    output = Path(request["outputDir"]).resolve(strict=True)
    path = Path(request["inputPath"]).resolve(strict=True)
    output.relative_to(staged / "staging")
    path.relative_to(staged / "assets")
    kind = request["kind"]
    if request["schemaVersion"] != 1 or kind not in ("crop", "disease", "intrusion") or output != request_path.parent:
        raise ValueError("Invalid worker request")
    if Path(request["modelPath"]).resolve(strict=True) != Path(__file__).with_name("models.json").resolve():
        raise ValueError("Invalid model manifest")
    try:
        check_weights({"crop": ["plant"], "disease": ["plant", "disease"], "intrusion": ["elephant"]}[kind])
        summary = video(path, output) if kind == "intrusion" else photo(kind, path, output, request.get("enabledLabels", []))
        result = {key: request[key] for key in ("schemaVersion", "jobId", "kind", "modelVersion")}
        temporary = output / "result.tmp"
        temporary.write_text(json.dumps({**result, "summary": summary}, allow_nan=False))
        temporary.replace(output / "result.json")
    except Exception as exc:
        code = ("FAILED_VALIDATION" if isinstance(exc, InvalidMedia) else "MODEL_UNAVAILABLE" if isinstance(exc, ModelUnavailable)
                else "STORAGE_EXHAUSTED" if isinstance(exc, OSError) and exc.errno == 28 else "INFERENCE_FAILED")
        message = str(exc)[:170] if code == "FAILED_VALIDATION" else ""
        (output / "error.json").write_text(json.dumps({"code": code, "message": message}))
        print(f"{type(exc).__name__}: {str(exc)[:180]}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
