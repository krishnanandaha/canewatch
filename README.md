# CaneWatch

A single-user sugarcane monitoring app. Upload a leaf photo to locate the region and run the classifier, watch for elephants using your phone's live camera, or compare dated crop photos. MongoDB stores jobs, results and alerts. Uploaded photos and archived job media stay under the local data directory.

## Run locally

Clone the repository to get the frontend, API, trained five-label classifier, pretrained leaf checkpoints and the original ConvNeXt classifier. The setup command verifies the required model files and downloads the pinned YOLO11s checkpoint from Ultralytics' GitHub release. [Model files and licenses](models/README.md)

### Windows with PowerShell

Install Git, Node.js 22.12 or later, 64-bit Python 3.12, MongoDB Community Server 8.0 and MongoDB Shell. Make `mongod` and `mongosh` available on your PATH. [MongoDB Windows installation](https://www.mongodb.com/docs/manual/tutorial/install-mongodb-on-windows/)

Run the one-time setup in PowerShell.

```powershell
git clone https://github.com/krishnanandaha/canewatch.git
cd canewatch
npm.cmd ci
py -3.12 -m venv .venv
$py = ".\.venv\Scripts\python.exe"
& $py -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.8.0+cpu torchvision==0.23.0+cpu
& $py -m pip install -r workers/ai/requirements.txt
& $py .\workers\ai\setup_models.py --profile tuned
npm.cmd run build
```

In another PowerShell window, start MongoDB on port 27018 and keep that window open.

```powershell
$db = "$env:LOCALAPPDATA\CaneWatch\mongo"
New-Item -ItemType Directory -Force $db | Out-Null
mongod --dbpath "$db" --bind_ip 127.0.0.1 --port 27018 --replSet rs0
```

In the repo's PowerShell window, initialize the replica set once for that database directory.

```powershell
mongosh "mongodb://127.0.0.1:27018/?directConnection=true" --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27018'}]})"
```

Start the app from the same window. Repeat these settings and the MongoDB start command on later runs.

```powershell
$env:MONGODB_URI = "mongodb://127.0.0.1:27018/sugarcane?replicaSet=rs0"
$env:AI_PYTHON_BIN = (Resolve-Path ".\.venv\Scripts\python.exe").Path
$env:DISEASE_MODEL = "tuned"
$env:ENABLED_DISEASE_LABELS = "healthy,red_rot,rust,yellow,mosaic"
npm.cmd start
```

### Linux with Compose

Use Node.js 22.12 or later, Python 3.12, uv and Docker Compose.

```sh
npm ci
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python --index https://download.pytorch.org/whl/cpu torch==2.8.0+cpu torchvision==0.23.0+cpu
uv pip install --python .venv/bin/python -r workers/ai/requirements.txt
.venv/bin/python workers/ai/setup_models.py --profile tuned
docker compose up -d --wait
npm run build
DISEASE_MODEL=tuned ENABLED_DISEASE_LABELS=healthy,red_rot,rust,yellow,mosaic npm start
```

Open `http://127.0.0.1:3000/`. For frontend development, run `npm run dev` alongside the API and open the URL Vite prints. Production builds serve the UI and API on the same origin. The API and MongoDB bind to loopback by default. The authenticated Codex Cloud preview uses `API_HOST=0.0.0.0` and port 3000.

| Setting | Default / purpose |
| --- | --- |
| `API_HOST`, `API_PORT` | `127.0.0.1`, `3000` |
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/sugarcane?replicaSet=rs0` |
| `DATA_ROOT` | `.data` beneath the checkout. Keep it and the MongoDB volume for persistent records. |
| `AI_PYTHON_BIN` | `.venv/bin/python` |
| `PHOTO_TIMEOUT_MS`, `VIDEO_TIMEOUT_MS` | 60,000 ms and 1,200,000 ms |
| `DISEASE_MODEL` | `pinned` uses the original ConvNeXt. `tuned` uses a locally trained head for the frozen MobileNetV3 backbone. |
| `ENABLED_DISEASE_LABELS` | Empty by default. The dataset-tuned preview uses `healthy,red_rot,rust,yellow,mosaic`. |

Photo uploads accept JPEG and PNG up to 10 MiB and 20 decoded megapixels. A single job runs at a time, with up to three attempts for retryable failures. Acknowledged alerts remain in history. Deleting an analysis removes its media and linked alert.

`GET /api/v1/health` reports local infrastructure and per-workflow readiness. If a checkpoint is missing, run model setup and restart the process. Archived recorded-video results remain available in History.

## Leaf voice assistant

Open a completed leaf diagnosis and choose **Ask a question**. Choose English or Kannada, then type a question or click the microphone and speak. The reply appears as text and plays aloud when the browser supplies a suitable voice. Follow-up questions use the same saved diagnosis and up to three recent exchanges. **Clear conversation** resets the chat.

1. Create a Gemini API key in a Google AI Studio Free-tier project with billing disabled. [Google AI Studio API keys](https://aistudio.google.com/apikey)
2. Copy `.env.example` to `.env` in the repository root. Set `GEMINI_API_KEY` there or in the server environment. The backend defaults to `GEMINI_MODEL=gemini-3.1-flash-lite` and also accepts `gemini-3.5-flash-lite`. Google lists standard text input and output for both on the free tier. [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing)
3. Run `npm ci`, `npm run build` and restart the CaneWatch server using the usual launch settings. Run the automated request and provider tests with `npm run test:voice-assistant`.

The Gemini request sends the question, a short history, and the diagnosis fields read from the saved result. Photos and microphone recordings stay out of Gemini requests. The browser's speech recognizer may use a separate online service. Microphone access requires HTTPS or localhost. If Kannada recognition or voices are unavailable, type and read replies in Kannada.

## Live elephant camera

Open **Live camera** on your phone over the HTTPS preview. Tap **Start monitoring**, allow camera access and use **Test sound** to check the phone's media volume. The page shows the feed, outlines detected elephants and plays one alarm per sighting. Playback retries after audio interruptions. If the browser still blocks playback, **Test sound** plays the pending alarms. Keep the page visible while monitoring. **Stop monitoring** releases the camera.

On a computer using DroidCam, choose **DroidCam** under **Camera source** before starting. If the browser shows green while the DroidCam app has a picture, use **Share DroidCam window**. In the browser's **Window** tab, select the DroidCam app and click **Share**. Keep DroidCam open and unminimized. Window sharing captures video frames. Elephant alarms still play through the browser.

One active camera sends JPEG samples of up to 384 KiB and 640 pixels per side. Requests run one at a time with a target spacing of 375 milliseconds between starts. The app warms the local YOLO worker after startup and keeps it ready between camera sessions. A five-second observed clear period re-arms the alarm, and 45 seconds of inactivity ends the camera session. Live frames are processed in memory. Saved alerts store timestamps and a detector revision.

## Model evaluation

Use `workers/ai/models.json` for revisions, expected checksums, thresholds and class order. The setup script checks published SHA-256 for weights and the published Git blob hash for the ConvNeXt configuration file. The plant detector checkpoint returns `diseased` and `healthy` region classes. Its boxes locate the input for the selected classifier.

### Train the dataset-tuned preview

Put the extracted dataset under `work/fine-tune/images` with the original `Healthy`, `Mosaic`, `RedRot`, `Rust` and `Yellow` directories. The training command removes exact duplicates and keeps perceptually similar photos together in a seeded, stratified 80/20 split. Three folds inside the training split establish score thresholds before the held-out split is scored. Feature extraction runs on the CPU and resumes from saved batches.

```sh
.venv/bin/python workers/ai/setup_models.py
.venv/bin/python workers/ai/train_disease.py --images work/fine-tune/images --work work/fine-tune/run \
  --holdout-photo 'Healthy/healthy (2).jpeg' --holdout-photo 'RedRot/redrot (3).jpeg'
```

The run directory contains the split, confusion matrices, per-class metrics, manifest and Safetensors head. Review the results before installing the bundle for the local preview.

```sh
mkdir -p models/tuned
cp work/fine-tune/run/{manifest.json,head.safetensors} models/tuned/
DISEASE_MODEL=tuned ENABLED_DISEASE_LABELS=healthy,red_rot,rust,yellow,mosaic npm start
```

The dataset-tuned model locates the leaf with a 320-pixel detector input and resizes the padded leaf crop to 224 pixels for MobileNetV3. It reports Healthy, Red Rot, Rust, Yellow Leaf and Mosaic when the highest-scoring label meets its own threshold. Yellow Leaf uses the archive's Yellow category. Smut and out-of-source field performance require separate validation.

### Evaluate the original ConvNeXt

Prepare a CSV of trusted labeled JPEG or PNG files with `path,label,group`. Paths are relative to the CSV. Use `healthy`, `smut`, `yellow_leaf_disease`, `out_of_scope` or `unsuitable` for labels. Group by collection source, farm or plant when building independent subsets.

```sh
.venv/bin/python workers/ai/evaluate.py work/evaluation.csv > work/photo-evaluation.json
```

The report excludes exact duplicates within the manifest. It reports the confusion matrix, per-label metrics, abstention, false healthy calls and latency. Use a source-disjoint held-out set for release checks. The pilot checks and coverage gaps are recorded in [validation.md](validation.md).

## Attribution

- [YOLO11s, Ultralytics](https://huggingface.co/Ultralytics/YOLO11/tree/8b8ac7d1fae7468f85dbf89670dd66f41f485aab), AGPL-3.0
- [Sugarcane leaf detector, Dila9812](https://huggingface.co/Dila9812/sugarcane-leaf-detector/tree/2de7a11800248ed1ebd48a170e28596a5380909f), Apache-2.0
- [Multi-crop disease models, IXR (agritechixr)](https://huggingface.co/ixrbhii/sugarcane-disease-convnext/tree/703201bd0025297c27dab8d7ffeaa40167cb34a4), CC BY 4.0. Training sources include [LeafNet](https://huggingface.co/datasets/enalis/LeafNet) and IXR field photos.
- [MobileNetV3 Large, timm](https://huggingface.co/timm/mobilenetv3_large_100.ra_in1k/tree/96f46a1c52932f27492dff66c72378eb99b443a7), Apache-2.0. The backbone is frozen at the ImageNet-1k checkpoint.
- [Sugarcane field on Kauai Island, Sherwin John Carlquist via DPLA and Wikimedia Commons](https://commons.wikimedia.org/wiki/File:(Saccharum_officinarum_field_on_Kauai_Island,_United_States)_-_DPLA_-_3b2ad5af4dfdde3f7da1ea069c46590e.jpg), CC BY 4.0. The dashboard crops the original photograph and places a gradient over it.
- Disease guidance draws on the TNAU Agritech Portal pages for [Smut](https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d2.html), [Yellow Leaf Disease](https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d1.html) and [Red Rot](https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d4.html).
- Rust guidance uses the [TNAU Agritech Portal](https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d3.html). Mosaic guidance uses the review [Sugarcane Mosaic Disease: Characteristics, Identification and Control](https://www.mdpi.com/2076-2607/9/9/1984).
