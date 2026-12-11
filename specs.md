# Smart Sugarcane Monitoring System — implementation specification

**Status:** MVP implementation specification, revision 0.10. See §3 for confirmed choices and §8 for selected Hugging Face checkpoints and release checks.\
**Canonical repository location:** `/specs.md` at the repository root.

## 1. Instructions for every implementation session

1. Read this file before planning or changing the repository. Read applicable repository instructions and inspect the existing code and tests.
2. Use this document as the baseline for scope, interfaces, data and acceptance criteria. Apply explicit user decisions first. If code and specification disagree, identify the discrepancy and resolve it against the latest approved requirements before changing public contracts.
3. Keep approved requirements stable across sessions. Update this file only for a user-approved change or an explicitly delegated decision. Record the revision, decision and affected sections in the change log. Do not silently turn a provisional default into an approved requirement.
4. Implement one vertical slice at a time through the UI, API, persistence and worker as applicable. Record progress in the session handoff or issue tracker. Include verified behavior, commands run, remaining blockers and the next unfinished acceptance criterion.
5. Ask about decisions that materially affect deployment, ownership, model claims or user workflow. Choose reversible implementation details within approved contracts.

## 2. Product and scope

A farmer-facing dashboard accepts still images for crop monitoring and disease detection. Live elephant monitoring uses the camera of the phone or device that opens the app. Dedicated sensors, installed cameras and field equipment remain outside the scope.

Prioritize D1 and E1. The first demo must show a healthy, named disease or inconclusive result from a sugarcane photo, a short action for a supported disease, and a persistent dashboard alert and audible alarm from a positive live camera frame. Crop monitoring remains in the project after these core flows.

| ID | MVP capability | User outcome |
| --- | --- | --- |
| C1 | Take or upload a crop photo and locate the main sugarcane plant or leaf with OpenCV | Review the highlighted region and compare dated photos for the same field or plant |
| E1 | Monitor phone camera frames using YOLO and OpenCV | View the live feed with elephant boxes and receive an audible, timestamped alert |
| D1 | Take or upload a sugarcane photo, locate and highlight the plant or leaf with OpenCV, then classify the detected region using a pretrained model | See whether the plant appears healthy, has a named supported disease with one short treatment or management action, or needs a clearer photo or expert review |
| H1 | Browse previous analyses and alerts | Reopen results, see processing status and retry eligible failed jobs |
| U1 | Use one responsive dashboard | Complete the photo and live camera workflows with clear instructions, feedback and readable results |

Later work may include accounts and farm roles, cross-upload reporting, exports, external alerts and multi-language UI. Confirmed requirements take precedence over this provisional sequencing. Live monitoring uses an existing device camera.

## 3. Confirmed decisions and open questions

| Decision | Status and baseline | Open detail |
| --- | --- | --- |
| Deployment and ownership | Confirmed: single user, localhost, no login | — |
| Plant detection | Confirmed: use OpenCV to locate and highlight the plant or leaf in photos, then classify the detected region in the disease workflow | Validate detector accuracy on the intended photo framing. Use one visible bounding box for the main subject in the MVP. |
| Plant image assets | A labeled dataset was reported. The supplied CSVs are measurement tables (§5). | Image files or dataset link, license, image-level classes, plant parts, source groups, and any boxes or masks. Trained weights have not been supplied. |
| Elephant alerts | Confirmed: live camera, audible alarm and a saved dashboard alert for each detection episode. | Verify on the demo phone. |
| Crop monitoring | Confirmed: photo capture/upload, plant highlighting and dated comparisons for the same field or plant | MVP UI default: choose Field or Plant, enter its identifier and confirm the capture date. |
| Input formats | Confirmed: still photos for crop and disease analysis and sampled live JPEG frames for elephant detection. | Verify camera access on the demo devices. |
| AI integration | Confirmed: separate Python worker, with Node.js running the web API and job orchestration | Target CPU or GPU and performance budget |
| Model sourcing | Confirmed: start with existing pretrained Hugging Face checkpoints and run inference locally. | Selected checkpoints and coverage in §8. Representative field photos and videos still need validation. |
| Disease guidance | Confirmed: show a short treatment or management action for supported diseases. | Each published action needs a reviewed agronomic source. |
| Language and locale | English UI, UTC storage for system timestamps, photo capture dates managed as calendar dates | Which languages and date display formats are required? |
| Limits and retention | Defaults in §5, manual deletion | What are typical file sizes and video durations? Is automatic expiry needed? |
| Model release thresholds | Freeze thresholds against representative held-out data before release | What are the target error rates and acceptable processing time on the demo hardware? |

The localhost baseline is for one trusted user. A reachable hosted deployment requires an approved authentication and ownership design before accepting files. If multi-user is selected, add authenticated owner-scoped access to every read, write and media stream. Do not reuse a global history in a hosted multi-user deployment.

## 4. Architecture and repository layout

- React and TypeScript with Vite and React Router. Use a single-origin production build served by Express and a Vite proxy during development.
- Node.js LTS, TypeScript, Express, MongoDB via Mongoose. Express owns upload validation, capture metadata, comparison queries, job orchestration, asset access and all public contracts. MongoDB holds metadata, jobs, results and alerts.
- Python worker with pinned dependencies for OpenCV, a licensed YOLO runtime and disease inference. OpenCV runs plant image decoding, preprocessing, detection and region extraction through the approved detection pipeline. Node launches the worker with a fixed executable and arguments, no shell. Use one worker process per active AI job initially. The worker reads local staged files and writes bounded results and artifacts. It has no public endpoint or MongoDB credentials.
- Store file bytes under a configured data root outside the public web tree. Keep MongoDB and the data directory on persistent local volumes. Use generated paths and authorize assets through the API.
- Split the repo into `apps/web`, `apps/api`, `workers/ai` and `packages/contracts`. Organize the API by upload, crop, intrusion, disease, job, report and asset responsibilities. Put pure business logic in services and persistence in repositories. Crop and disease analysis share the OpenCV plant detection stage. Share public TypeScript contracts with React. Version and validate the Python request and result contract separately.
- Use a local MongoDB replica set so multi-document transactions are available. Compose can initialize the replica set and wait for it to become healthy. Bind the application to loopback in the local profile.

```text
Browser → Express API → MongoDB
                │
                ├─ Local asset storage
                └─ Job runner → Python inference → staged result + artifacts
```

## 5. Upload and data contracts

| Feature | Accepted files | Provisional limits |
| --- | --- | --- |
| Crop | JPEG or PNG | 10 MiB, 20 megapixels decoded |
| Live camera frame | JPEG sampled from the browser camera | 384 KiB, 640 pixels per side |
| Disease | JPEG or PNG | 10 MiB, 20 megapixels decoded |

Every upload uses one multipart file part named `file`. Crop uploads also include the three text fields below. Stream to staging, enforce size while reading and verify type by signature and decoder. Reject invalid formats and corrupted media. Ignore client-provided paths and treat original basenames as display strings. Use decoded media dimensions and enforce runtime limits during decoding. Do not fetch URLs from uploads or serve unvalidated worker paths.

### Crop photo monitoring

- For both photo workflows, offer device capture through the browser's image input where supported and a standard file picker. Submit one still photo per request. For crop monitoring, the farmer selects `subjectType` (`field` or `plant`), enters `subjectId` (trimmed, case-sensitive, 1–64 characters), and confirms `captureDate` (valid ISO calendar date, `YYYY-MM-DD`). Default the form date to the current date in the browser and allow correction before submission. Persist the farmer-confirmed date independently of the upload timestamp. The backend requires an explicit date and does not derive it from EXIF.
- Run the common OpenCV plant detection stage below. Show the orientation-normalized photo, highlighted region and detection status. An unsuitable photo or one without a usable plant remains a dated observation with its outcome visible. Decode errors and worker failures appear in job history. Only completed observations appear in the comparison report.
- Group observations by `subjectType + subjectId`. Show a dated list with optional inclusive date bounds. Allow selection of two completed observations in that group for a side-by-side comparison with date, image, region overlay and detection status. Keep same-date observations separate and order them consistently. Do not link an observation in one group to an observation in another.
- Guide the farmer to photograph the same subject from a similar angle, distance and lighting for comparison. Report visible changes for the farmer to assess. The MVP does not estimate temperature, humidity, soil moisture, plant counts or physical height from ordinary photos.

### Supplied Manzano CSVs

| File | Rows | Columns | Content |
| --- | ---: | --- | --- |
| `Manzano2022COMPAG_coordinates.csv` | 12 | `Node_ID,x,y` | One coordinate pair per node |
| `Manzano2022COMPAG_data.csv` | 15,777 | `t,Node_ID,Temp,Moist` | Timestamped temperature and moisture readings for the same 12 nodes |

The files are reference material from the earlier measurement-based proposal. They supply no image paths, disease labels or plant locations within images. Photo-based crop monitoring and disease model training require actual images. The MVP accepts photos for crop monitoring.

### Live elephant monitoring

- Request camera permission on the device displaying the preview. Prefer the phone's rear camera. The browser shows its direct media stream with normalized elephant boxes from sampled frames. On a desktop, an explicitly shared DroidCam window can provide the video stream when its virtual webcam feed fails.
- Send bounded JPEG samples one at a time with a target spacing of 375 milliseconds between requests. The local worker warms the pinned YOLO11s detector on startup and can reuse it across camera sessions. Use model-defined NMS and a provisional confidence floor of 0.50.
- On the first positive frame, show **Elephant detected**, play a sound and save a timestamped alert. After five seconds of sampled frames without an elephant, re-arm for the next sighting. Stop or an expired session releases the camera connection. If the browser blocks audio, retain the pending alarm so the user can play it through Test sound. Frames are held in memory during inference.
- Existing recorded-video job results and alerts remain available in history.

### Shared OpenCV plant detection

1. Decode the JPEG or PNG without applying implicit rotation, apply EXIF orientation once, and validate the decoded dimensions. Write a browser-compatible normalized preview with no residual orientation metadata. Define all returned boxes against this preview. Keep preview generation and detection in the same worker job.
2. Use OpenCV to locate a sugarcane plant or leaf according to the detector manifest. Select the detection technique after reviewing image framing and available annotations. A trained detector can run via OpenCV DNN if its exported operations are supported. Use a color or contour baseline only if held-out positives and negatives establish that it works for the approved capture conditions.
3. The MVP highlights one main subject. Choose the highest-ranked eligible region using a deterministic tie break, clamp the bounds, and reject invalid or undersized crops according to the detector manifest. Return one normalized box relative to the preview for the UI to overlay.
4. Return the preview with `detected`, or with `inconclusive` and a reason when no region is usable. Use `NO_PLANT_DETECTED` for no accepted detection and `UNSUITABLE_IMAGE` for a defined quality-check rejection. Skip disease inference in both cases. A corrupted file or inference crash follows the job failure path.

### Disease classification

- After successful plant detection, crop the detected region using the same preprocessing and padding policy used during evaluation, run the classifier, and show the result for that region. Keep the plant detection score distinct from the disease classification score.

- Return one of three outcomes. **No supported disease detected** is the display text for `healthy` and requires the model's approved Healthy class above its threshold. **Possible [disease name]** is the display text for `disease_detected` and requires an approved disease label above its threshold. Show one short action below the disease name. **Inconclusive** displays a reason and a retry or expert-review prompt. Use this outcome for poor framing, low confidence or an unapproved top label. A photo result describes visible evidence in the uploaded image.
- Keep Red Rot, Smut and Yellow Leaf Disease as project targets. The first selected disease checkpoint can evaluate Smut and Yellow Leaf alongside Healthy. Its Sett Rot label is a distinct condition and must never map to Red Rot. Red Rot coverage requires a separately validated checkpoint or a replacement pretrained model per §8. Record explicitly which targets are available in the chosen release.
- The model card defines input type, supported classes, preprocessing, input resolution, score interpretation and abstention thresholds. Abstain below the approved threshold or when explicit input checks reject image quality. Warn that a valid upload may still be unsuitable. Thresholding alone does not establish that out-of-distribution inputs will be rejected.
- Red Rot and Smut may require visible symptoms on other plant parts. Require evidence that the approved photo input supports the stated classes. Record unsupported labels and acquire appropriate data or ask the user to revise the input scope before release.
- Validate the pretrained checkpoints on licensed labeled images with provenance and reproducible preprocessing. Group by farm, plant or collection source where available, and deduplicate before threshold tuning. Keep an independent evaluation set. Record per-class precision, recall and F1, a confusion matrix and abstention coverage. Include out-of-scope symptoms and inspect how often the pipeline calls those photos healthy.
- When a required detector or classifier artifact is unavailable or invalid, disable submission for the affected workflow, explain its availability and respond with `MODEL_UNAVAILABLE` to direct requests. Mock predictions belong only in tests.

### Short disease management guidance

- Use a versioned content map keyed by canonical disease ID. Each enabled disease entry has `text` (one action, at most 12 words), `sourceUrl` (a reviewed agricultural extension or crop-protection source) and `contentVersion`. Node attaches the entry to the result before saving it. Use existing guidance for the same result when reopened from history.
- Label the UI line **What to do**. Use the source's management or prevention action when it describes no curative treatment. Keep product names, doses and guaranteed cure claims out of the MVP. Do not generate the text with a language model. A disease label is eligible for release only after its relevant action has been reviewed.
- Draft copy for review includes Smut “Mark affected plants and ask your local extension office.” Yellow Leaf Disease “Use certified clean planting material when replanting.” Red Rot “Keep affected cane out of planting material.” Verify each line against its cited source before enabling it. For healthy or inconclusive results, show no disease treatment.

## 6. MongoDB data model

Use ObjectId primary keys, UTC timestamps, integer milliseconds for video offsets, ISO date strings for capture dates and explicit enums. Validate DTOs at boundaries. Unless stated optional, fields below are required. Use typed nested schemas and bounded arrays. Use job IDs as history IDs.

| Collection | Fields | Indexes |
| --- | --- | --- |
| `assets` | `_id, storageKey, displayName, mediaType, byteSize, sha256, purpose, state, createdAt`; optional `jobId` and `mediaInfo`. Purpose is `input`, `photo_preview` or `annotated_video`. State is staging or ready. | Unique storageKey, jobId |
| `jobs` | `_id, kind, inputAssetId, status, attempt, nextRunAt, createdAt, updatedAt`; optional `progressPct, startedAt, finishedAt, leaseToken, leaseUntil, modelVersion, error, idempotencyKey, requestHash, cropInput` | `(status,nextRunAt,createdAt)`, `(status,leaseUntil)`, `(createdAt desc,_id desc)`, `(kind,createdAt desc,_id desc)`, partial unique idempotencyKey, crop observation index below |
| `results` | `_id, jobId, kind, schemaVersion, summary, createdAt` | Unique jobId |
| `alerts` | `_id, kind: elephant_detected, createdAt`; live alerts include `source: live_camera, modelVersion`. Archived video alerts include `jobId, firstDetectionMs`. `acknowledgedAt` is optional. | Partial unique index on recorded job IDs, `(createdAt desc,_id desc)` |

For crop jobs, require `cropInput: {subjectType, subjectId, captureDate}`. Omit it for other kinds. Index `(kind, status, cropInput.subjectType, cropInput.subjectId, cropInput.captureDate desc, _id desc)` for crop observation queries. Dates remain calendar strings. Use the result and preview asset references from the existing job and result records for comparisons.

For both photo workflows, `plantRegion` is null when no region is usable. Otherwise it has `box` and nullable `score`. The box is `[xMin,yMin,xMax,yMax]` normalized to the preview dimensions. Require finite coordinates between zero and one, with positive width and height. A classifier abstention can still carry a valid plant region.

Result summaries by kind:

- `crop` — `outcome, reasonCode, plantRegion, previewAssetId`. Outcome is `detected` or `inconclusive`. Reason is null for a detection, otherwise `NO_PLANT_DETECTED` or `UNSUITABLE_IMAGE`. Plant region is null for an inconclusive result.
- Archived `intrusion` — `detected, firstDetectionMs, durationMs, annotatedAssetId, confidenceThreshold, samples[]`. `firstDetectionMs` is null for negative results. Each sample has `timeMs, score, box`.
- `disease` — `outcome, label, score, reasonCode, plantRegion, previewAssetId, guidance`. `outcome` is `healthy`, `disease_detected` or `inconclusive`. `label` is `healthy` for a healthy result, the canonical disease ID for a disease result and null for inconclusive. Classifier `score` is null when classification did not run. `reasonCode` is null for conclusive outcomes and one of `NO_PLANT_DETECTED`, `LOW_CONFIDENCE`, `UNSUITABLE_IMAGE` or `UNSUPPORTED_CLASS` for inconclusive outcomes. `guidance` is required for a disease result and null otherwise. Store `{text,sourceUrl,contentVersion}` as a snapshot. Record the pinned detection/classification pipeline version on the job.

Jobs have kinds `crop | intrusion | disease` and states `queued | running | succeeded | failed | deleting`. Result presence is required for succeeded jobs and results are hidden before success. Job errors use `code, message, retryable` with optional bounded details.

## 7. Public API

Base URL is `/api/v1`. Requests and responses use JSON unless stated. Mutations return the resulting resource or status. Resource IDs are ObjectIds serialized as strings. Dates and timestamps use ISO strings.

| Method and path | Request | Success |
| --- | --- | --- |
| GET `/health` | — | 200 with app, database, storage and per-model readiness; 503 if critical infrastructure is unavailable |
| POST `/crop/uploads` | multipart `file, subjectType, subjectId, captureDate` | 202 with job summary and Location |
| GET `/crop/observations` | required `subjectType, subjectId`; optional `from, to, cursor, limit` | 200 with `items, nextCursor` |
| POST `/intrusion/live` | — | 201 with a temporary session ID |
| POST `/intrusion/live/:id/frames` | JPEG request body | 200 with bounded elephant boxes and the active alert, if present |
| DELETE `/intrusion/live/:id` | — | 204 when the camera session ends |
| POST `/disease/uploads` | multipart | 202 with job summary and Location |
| GET `/jobs` | optional `kind, status, cursor, limit` | 200 with `items, nextCursor` |
| GET `/jobs/:id` | — | 200 with job detail and `result` or null |
| POST `/jobs/:id/retry` | empty body | 202 with the same job requeued if eligible |
| DELETE `/jobs/:id` | — | 202 when marked deleting; 409 while running |
| GET or HEAD `/assets/:id` | optional byte Range | 200 or 206 with typed asset bytes or headers |
| GET `/alerts` | optional `acknowledged, cursor, limit` | 200 with `items, nextCursor` |
| PATCH `/alerts/:id` | `{"acknowledged":true}` | 200 with updated alert; repeated requests preserve first timestamp |

- Job summary fields are `id, kind, status, displayName, createdAt, updatedAt, startedAt, finishedAt, attempt, progressPct, error`. Detail adds `inputAssetId, modelVersion, cropInput, result`. A result exposes `kind, schemaVersion, summary, createdAt`. Alert DTO exposes `id, kind, source, createdAt, acknowledgedAt` and nullable `jobId, firstDetectionMs` for archived video alerts. Return null for unset optional public properties. Internal paths and leases stay private.
- Jobs and alerts use descending `createdAt, id` keyset pagination. Crop observations use descending `captureDate, jobId`. An observation exposes `jobId, subjectType, subjectId, captureDate, outcome, reasonCode, plantRegion, previewAssetId`. Bind opaque cursors to list type and normalized filters. Default page size 25, cap 100. Date bounds are inclusive. Return 400 for invalid dates or a reversed range.
- Support an optional `Idempotency-Key` header up to 128 characters. Compare kind, file digest and normalized crop metadata on replays, return the original job and Location for identical requests and `409` for a mismatch. Clean up duplicate staged files.
- Error envelope is `{"error":{"code":"...","message":"...","details":null,"requestId":"..."}}`. Synchronous status mapping includes 400 invalid request/cursor, 404 missing resource, 409 state/type/idempotency conflict, 413 oversized input, 415 unsupported type, 416 invalid byte range, 422 invalid decoded input, 429 upload saturation, 503 missing dependency/model. Asynchronous validation errors appear in the job detail, with `FAILED_VALIDATION` and bounded readable details. Use a generic 500 response with a correlating request ID.
- Assets are available only for accessible jobs, never through static storage URLs. Reject deletion-in-progress and staging assets. Implement a single byte range per request, Content-Length, correct MIME and `X-Content-Type-Options: nosniff`. Serve normalized image previews for overlays and comparisons.

## 8. Service-layer contracts and job lifecycle

Signatures show business inputs. Service methods return typed results or typed errors. Express handles HTTP mapping and repositories own MongoDB operations.

| Service function | Responsibility |
| --- | --- |
| `UploadService.submit(kind, fileStream, cropInput?, idempotencyKey?) → JobSummary` | Validate file and form metadata, check model readiness, stage and hash bytes, promote the input, create asset/job in a transaction and handle replays |
| `AssetService.open(assetId, range?) → AssetStream` | Check linked job and asset state, derive physical path beneath data root, resolve byte range |
| `CropObservationService.list(subject, dateRange, page) → CropObservationPage` | Validate filters, page succeeded crop jobs using the subject/date index, and return bounded summaries joined to committed previews |
| `JobService.list(filters, page) → JobPage` | Query stable history and join input display names |
| `JobService.get(id) → JobDetail` | Resolve public detail and visible result |
| `JobService.retry(id) → JobSummary` | Atomically requeue eligible errors and enforce attempt cap |
| `JobService.delete(id) → DeleteStatus` | Atomically mark an eligible job deleting and schedule cleanup |
| `JobRunner.claimNext(now) → Lease or null` | Claim the earliest eligible job and increment its attempt atomically |
| `JobRunner.execute(lease) → void` | Dispatch the matching Python pipeline, validate output, renew lease and finalize |
| `AiWorker.run(kind, inputPath, scratchDir, modelConfig) → WorkerResult` | Spawn the pinned worker with a validated request; enforce deadline and output caps |
| Python `detect_plant(image, detector_config) → PlantRegion or None` | Locate the usable sugarcane region with OpenCV and return its box and optional detector score |
| Python `classify_disease(image, region, classifier_config) → DiseaseOutcome` | Classify the located region with manifest-defined preprocessing and abstention |
| `DiseaseGuidanceService.get(diseaseId) → Guidance` | Resolve and validate the approved short action and source for an enabled disease |
| `ResultService.publish(lease, result, artifacts) → void` | Stage outputs and publish a complete result, optional alert and successful state |
| `AlertService.list(filters, page) → AlertPage` | Read alerts using stable pagination |
| `AlertService.acknowledge(id) → Alert` | Set acknowledgedAt once and return the stored state |
| `CleanupService.reconcile(now) → void` | Reclaim expired leases, remove orphaned staging artifacts and finish deletions |

### Processing and consistency

1. Finish staged upload validation and persist the input bytes under a generated key before committing the asset and queued job. Return 202 after the transaction commits. If the transaction fails, remove the unreferenced file or let reconciliation remove it after a grace period.
2. Start with one processing slot. Claim with a compare-and-set update, using an opaque lease token and a 60-second lease renewed every 15 seconds. Set attempt to zero at submission and increment on claim. A worker that loses the lease stops and discards its staging directory. Reconciliation moves expired jobs to failed with a retryable error when eligible. The user can retry up to three total attempts. Validation failures and exhausted attempts are terminal.
3. Use unique staging paths per attempt. Transient database transaction errors use driver retries. Clean abandoned staging files through reconciliation. Crop comparison reads only succeeded jobs and their committed results.
4. Promote and verify the generated preview or annotated video before database publication. Use one transaction to check the current lease and commit the summary, output asset when present, alert when positive and succeeded state. Create alerts only for positive elephant results. Use unique result and alert job indexes to enforce one per job across retries. The transaction determines visibility. Reconciliation removes unreferenced promoted files after the grace period.
5. On failure, update only while holding the lease and persist a stable code, user-readable message and retryability. Map invalid input, missing or incompatible weights, inference failure, timeout, storage exhaustion and lease expiration separately. Do not expose internal paths or stack traces.
6. For deletion, hide the job, assets and alerts immediately after marking. Delete files idempotently while metadata is still available, then delete dependent documents and the job in a transaction. A repeated cleanup run finishes partial work. Recheck current job state when starting a stream. An already-open local stream may finish.
7. At startup, probe disk and MongoDB transaction support, start reconciliation and validate model manifests. Shut down by stopping claims, terminating active child processes after the configured grace period and releasing leases or letting them expire.

### Python worker protocol

Use a versioned JSON request file and an atomic JSON result file. The subprocess receives only the absolute request file path. Every request includes `schemaVersion: 1, jobId, kind, inputPath, outputDir, modelPath, modelVersion` and kind-specific validated thresholds. Restrict paths to configured roots, prohibit symlinks from escaping those roots and pass only server-generated paths. `kind` is `crop`, `intrusion` or `disease`. Crop comparison metadata stays in Node and MongoDB. The detector needs only the photo and model configuration.

Exit zero only after writing a valid result file. Intrusion returns the summary in §6 with `annotatedFile` as a basename in place of `annotatedAssetId`. Crop and disease return their §6 summaries with `previewFile` as a basename in place of `previewAssetId`. The worker disease summary omits `guidance`. Node validates the label against the approved registry and adds the guidance snapshot before publication. All worker variants return the request schema version, job ID, kind and actual model version so Node can verify correspondence. On failure, exit nonzero with a bounded diagnostic written to stderr and an optional structured error file. Validate all output schemas and inspect the generated media before promotion. Bound output JSON to 256 KiB. Initial execution budgets are 20 minutes for video and 60 seconds for a photo, configurable and subject to hardware checks. Independently verify elapsed deadlines and kill the child process group if the deadline expires.

For crop requests, `modelPath` points to the approved plant detector manifest. For disease requests, `modelPath` points to the validated pipeline manifest and `modelVersion` identifies that manifest. The manifest pins the OpenCV detector configuration and any detector weights, the classifier artifact, class order, input framing, preprocessing and thresholds. Verify both stages at startup and keep them on the same input orientation and crop convention.

### Selected Hugging Face pretrained checkpoints

| Purpose | Repository, pinned revision and artifact | Choice and validation gap |
| --- | --- | --- |
| Elephant detection | `Ultralytics/YOLO11`, `8b8ac7d1fae7468f85dbf89670dd66f41f485aab`, `yolo11s.pt` | First choice for a local demo balancing video processing time and detection quality. COCO includes the elephant class. The checkpoint is AGPL-3.0. Verify the runtime label map and measure recall on distant elephants and latency on the demo hardware. [Hugging Face](https://huggingface.co/Ultralytics/YOLO11/tree/8b8ac7d1fae7468f85dbf89670dd66f41f485aab) · [COCO label map](https://github.com/ultralytics/ultralytics/blob/main/ultralytics/cfg/datasets/coco.yaml) |
| Sugarcane disease classification | `ixrbhii/sugarcane-disease-convnext`, `703201bd0025297c27dab8d7ffeaa40167cb34a4`, `model.safetensors` and `config.json` | First choice because the author provides an exact 11-class list, preprocessing, per-class metrics and attribution terms (CC BY 4.0). Includes Healthy, Smut and Yellow Leaf. Author-reported results are from their own data sources. Candidate requires field-image validation before enabling the labels. [Hugging Face](https://huggingface.co/ixrbhii/sugarcane-disease-convnext/tree/703201bd0025297c27dab8d7ffeaa40167cb34a4) |
| Plant or leaf localization | `Dila9812/sugarcane-leaf-detector`, `2de7a11800248ed1ebd48a170e28596a5380909f`, `best.pt` | First pretrained candidate to evaluate. The repository declares Apache 2.0 and provides little class or evaluation documentation. Inspect the actual checkpoint's class map and verify that its boxes cover usable sugarcane regions. Use OpenCV for preprocessing, box geometry and crop extraction, and OpenCV DNN for inference if validated ONNX export is compatible. [Hugging Face](https://huggingface.co/Dila9812/sugarcane-leaf-detector/tree/2de7a11800248ed1ebd48a170e28596a5380909f) |
| Red Rot candidate | `rmezapi/sugarcane-diagnosis-swin-tiny`, `6ffd780792a79d731c1a865a6f93569c8c3169d5`, `model.safetensors` and `config.json` | MIT-licensed candidate with Red Rot. Its config has generic IDs. The author's demo maps output index 2 to Red Rot and uses the Swin base model image processor. Verify the mapping, pin preprocessing and validate on Red Rot and visually similar conditions before adding coverage. [Hugging Face](https://huggingface.co/rmezapi/sugarcane-diagnosis-swin-tiny/tree/6ffd780792a79d731c1a865a6f93569c8c3169d5) · [Author’s class mapping](https://huggingface.co/spaces/rmezapi/sugarcane-diagnosis-swin-tiny/blob/main/app.py) |

Artifact setup must use the pinned repository revisions, verify SHA-256 from trusted repository metadata, preserve attribution and license terms, and load model artifacts locally. Prefer safetensors for classification. Treat `.pt` as a trusted setup artifact only, with provenance verification and no user-supplied model weights. Pin the library versions and run inference without custom remote model code. Downloads happen during setup. Uploaded photos and videos stay in the local app.

### Dataset-tuned disease preview

The user approved training on the supplied five-class sugarcane photo dataset with an 80/20 split. Use the lower-compute transfer-learning path by freezing an ImageNet-pretrained backbone and training a classification head. Keep exact duplicates out of the split and group near-duplicates. Fit and calibrate using the training split, then report the held-out performance. The photo localization and crop policy must match between evaluation and inference. The dataset-tuned preview covers Healthy, Red Rot, Rust, Yellow Leaf and Mosaic. Yellow Leaf represents the archive's Yellow category. Extend coverage using the same fixed training and held-out photos from revision 0.5. Keep class-level results distinct from lesion detection or field validation on a separate dataset.

### Model evaluation and integration plan

1. Build the MVP around the pretrained weights. Inventory the supplied or licensed validation images and clips, licenses, labels, class counts and source groups. Include healthy, diseased, out-of-scope and unsuitable photos. Use representative positive and negative videos. Separate threshold tuning from held-out evaluation and check for duplicate examples across the splits.
2. For ConvNeXt, read the 11-class order from the pinned config and use the documented timm preprocessing for 224 × 224 RGB. Verify the IDs for Healthy (5), Smut (8) and Yellow Leaf (9). Translate these to `healthy`, `smut` and `yellow_leaf_disease` only after validation. Run selection over all model outputs. Map an unapproved top label to `UNSUPPORTED_CLASS` rather than re-ranking just enabled labels. Set and record class thresholds on validation data.
3. Evaluate localization independently on close-ups and on crop monitoring photos. Record detection precision, recall and overlap with reviewed boxes. Evaluate the classifier on detector-produced crops so counts include failures anywhere in the pipeline. Report per-class metrics, false healthy results on symptomatic inputs, abstention, and latency. For elephants, measure live detection latency, alert behavior and box alignment. Recheck readiness and output on the target hardware.
4. Deliver the first demo with the selected classifier's validated Healthy class and supported disease labels with approved guidance. Red Rot coverage stays open. To claim all three original diseases, validate a pretrained model with all required labels or a validated multi-model decision rule. Skip parallel prediction voting by raw confidence. If suitable pretrained coverage remains unavailable, flag the gap for a scope decision before declaring those targets satisfied.
5. Save a local manifest with repository, revision, filenames, checksums, runtimes, exact class order, preprocessing, accepted labels and thresholds. Store evaluation results, usage terms, fixture provenance and reproducible commands. Do not require model training for the first demo.

## 9. Frontend flows and shared behavior

| Route | Main content and actions |
| --- | --- |
| `/` | Photo tools, live camera, recent jobs and latest dashboard alerts |
| `/crop` | Take or select a photo, enter the field or plant identifier, confirm the date and submit |
| `/crop/compare` | Pick a field or plant, browse dated crop observations and select two for comparison |
| `/intrusion` | Live phone camera, elephant boxes, Start/Stop monitoring and Test sound |
| `/disease` | Take or select a photo, with supported input guidance, pipeline availability and an image preview |
| `/history` | Paginated job records with kind and status filters |
| `/history/:id` | Upload metadata, status, progress, type-specific result and retry/delete controls |
| `/alerts` | Paginated alerts, acknowledged filter, analysis link and acknowledgement |

- Standard flow is select, validate, submit, redirect to job detail and poll every two seconds while queued or running. Stop polling at terminal state, on unmount or when the page is hidden. Refresh immediately on return to a visible active tab. Distinguish upload progress and worker state. Show indeterminate progress when the worker cannot establish a reliable percentage.
- Crop results show the highlighted photo or a reason a region could not be highlighted. Offer a link from the result into its field or plant comparison group. The comparison page shows dated thumbnails and a responsive two-photo view. Changing the group or dates resets the cursor and selected photos. Show an empty state or a prompt to add a second photo when needed.
- Live detection shows a banner, plays an audible alert and stores the alert in Alerts. Archived intrusion jobs retain their result videos and first detection offsets.
- Disease results show the orientation-correct image and overlay the detected region in the same coordinate space. Display one of the three result states from §5 and the model score when available. For a named disease, place the one-line **What to do** action directly below the name, with a source link.
- Use visible labels, keyboard-accessible navigation, mobile layouts and accessible status announcements. Pair each highlight with text indicating the detection outcome. Reserve destructive confirmation for permanent job deletion. Preserve filters in the URL where practical.

## 10. Development, deployment and verification

- Provide a documented localhost startup command using Compose for MongoDB and persistent data, plus reproducible commands for dependency installation, pretrained model setup, development, evaluation, tests and production build. Pin dependencies and model artifacts. Keep secrets, input datasets and uploaded data out of version control. The approved local checkout includes checksum-verified leaf and classifier weights with attribution. The setup script retrieves the pinned elephant checkpoint from its official GitHub release.
- Example configuration names are `MONGODB_URI`, `DATA_ROOT`, `AI_PYTHON_BIN`, `PLANT_DETECTOR_MANIFEST`, `ELEPHANT_MODEL_MANIFEST`, `DISEASE_MODEL_MANIFEST` and `API_PORT`. Document each limit, timeout, model path and expected readiness result. Starting without model artifacts keeps the dashboard and previous records accessible. Each upload flow displays its own readiness; a missing classifier leaves crop uploads available when the plant detector is ready.
- Log request ID, job ID, kind, attempt, duration, error code and model version. Exclude uploaded contents. Track queue depth and failed jobs through logs or local diagnostics. Use bounded decompression, process timeouts, request limits and restrictive local storage permissions.
- Use generated image fixtures for deterministic preprocessing and schema checks and licensed or user-authorized photos and videos for model integration and manual verification. Record source and expected behavior for each real fixture.

| ID | Acceptance checks |
| --- | --- |
| C1 | Take a photo on a supported device and select an existing photo through the fallback picker. Submit two photos for the same field or plant with different dates and verify the dated comparison with aligned overlays. Cover another subject, two photos on the same date, invalid metadata, date filtering, image orientation, no usable plant and malformed or oversized images. |
| E1 | Start monitoring with camera permission. Test positive and negative camera streams using the pinned checkpoint. Verify the live preview, elephant boxes, saved alert, sound, rearming and release of the camera on Stop. Verify direct recorded uploads are unavailable and archived results still reopen. |
| D1 | Upload a held-out healthy photo and require “No supported disease detected” with no treatment line. Upload a positive image for each enabled disease and require the expected name and one reviewed action of at most 12 words. Cover blurry and unsupported images, no detected region, corrupt input, EXIF rotation and missing models. Verify the supplied weights are the pinned checkpoint and record class coverage, performance and latency. |
| H1 | Reopen prior results after restarting the app. Check history pagination, retry of a transient failure, crash recovery, stable alert acknowledgement and deletion cleanup. Verify partial results stay hidden during an interrupted publish. |
| U1 | Complete all flows using a keyboard and in a narrow viewport. Confirm understandable errors, loading and empty states. |
| Ops | Start from a clean checkout using the documented commands. Confirm local binding, storage persistence and readiness with available models. Check that double submission with the same key produces one job. |

## 11. Implementation order

1. **Foundation.** Create the repository layout, local runtime, shared contracts, navigation, storage, API and job orchestration. Prepare the pinned pretrained models and real validation fixtures.
2. **Core disease and elephant slices.** Implement photo localization, healthy and named disease outcomes, and the short guidance registry. Implement live camera monitoring, audible alarms and persistent dashboard alerts. Run the D1 and E1 acceptance checks before completing crop comparison.
3. **Crop monitoring and history.** Reuse validated plant localization for photo capture, uploads, highlighting and dated comparison. Finish record browsing and the remaining project acceptance checks.
4. **MVP release.** Document startup, validation metrics, enabled diseases and outstanding label coverage. Mark the originally requested disease targets complete only when coverage has actually been verified or the user has approved a scope change.

## 12. Change log

- **0.1** — Defined the initial implementation contract. Confirmed the single-user localhost demo, dashboard alerts after video analysis, crop template with on-screen reporting, Python AI worker and availability of a labeled disease dataset. Model artifact details and evaluation criteria remain open.
- **0.2** — Added OpenCV-based plant detection for uploaded images, specified its worker and data contracts, and inventoried the two Manzano CSVs. The scope of still-image inputs and the exact plant result presentation are pending clarification.
- **0.3** — Confirmed crop photo capture and dated field/plant comparisons, kept recorded video for elephant alerts, and confirmed a visible plant highlight before disease classification. Replaced the crop spreadsheet schema, service and endpoints with photo observation contracts.
- **0.4** — Prioritized disease diagnosis and elephant video alerts. Defined explicit healthy, named disease and inconclusive outcomes, added a short reviewed action to disease results, and selected pinned Hugging Face checkpoints for the first demo. Documented the Red Rot coverage gap and evaluation requirements.

- **0.5** — Approved dataset-tuned disease classification using an 80/20 split. Added the transfer-learning evaluation path in §8 for Healthy and Red Rot.
- **0.6** — Approved Rust, Yellow Leaf and Mosaic in the dataset-tuned preview and retained the existing 80/20 split in §8.
- **0.7** — Replaced new elephant video uploads with phone-camera monitoring, audible alarms and live alerts. Retained the recorded-video archive. Updated §§2–10.
- **0.8** — Added an explicit DroidCam window-sharing fallback for virtual webcam preview failures in §5.
- **0.9** — Warmed live inference, reduced sampling delay and preserved alarms when the browser blocks audio. Updated §5.
- **0.10** — Approved bundling the leaf and classifier checkpoints for GitHub clones. Documented checksum verification and the official GitHub download for YOLO11s in §10.
