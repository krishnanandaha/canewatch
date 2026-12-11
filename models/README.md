# Model files

The trained five-class head and its manifest are included with the checkout. The setup script verifies each pretrained checkpoint against `workers/ai/models.json` before it is installed. Pretrained checkpoint files are unchanged from their upstream releases.

| Model | Location | Attribution and license |
| --- | --- | --- |
| Sugarcane leaf detector | `plant/best.pt` | Dila9812, [Apache-2.0](APACHE-2.0.txt). [Pinned upstream checkpoint](https://huggingface.co/Dila9812/sugarcane-leaf-detector/tree/2de7a11800248ed1ebd48a170e28596a5380909f) |
| MobileNetV3 Large | `backbone/model.safetensors` | Ross Wightman and timm contributors, [Apache-2.0](APACHE-2.0.txt). [Pinned upstream checkpoint](https://huggingface.co/timm/mobilenetv3_large_100.ra_in1k/tree/96f46a1c52932f27492dff66c72378eb99b443a7) |
| Tuned sugarcane classifier | `tuned/head.safetensors` and `tuned/manifest.json` | Trained for CaneWatch. [Evaluation notes](../validation.md#five-label-preview) |
| YOLO11s | Downloaded to `elephant/yolo11s.pt` by setup | Ultralytics, [AGPL-3.0](https://github.com/ultralytics/ultralytics/blob/v8.3.228/LICENSE). [Official GitHub checkpoint](https://github.com/ultralytics/assets/releases/tag/v8.3.0) · [Pinned model card](https://huggingface.co/Ultralytics/YOLO11/tree/8b8ac7d1fae7468f85dbf89670dd66f41f485aab) |
| Original ConvNeXt classifier | `disease/config.json` and `disease/model.safetensors` | IXR (agritechixr), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). [Pinned upstream checkpoint](https://huggingface.co/ixrbhii/sugarcane-disease-convnext/tree/703201bd0025297c27dab8d7ffeaa40167cb34a4) |
