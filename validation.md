# MVP validation and handoff

## Leaf voice assistant

`npm run test:voice-assistant` covers request limits, saved-result validation, Gemini SDK prompt construction and request errors using mocks. The browser check submitted fresh Red Rot and Healthy photos to the real classifier in a separate test database. It then verified that the assistant used the corresponding records, carried forward follow-ups, switched between English and Kannada, played and stopped simulated speech, and fell back to typed questions after denied permissions or unavailable speech features. The mocked free-quota response preserved the question for retry.

Live Gemini responses and physical device speech support require a Free-tier key and a microphone and speaker check. Automated tests used no Gemini quota.

## Live elephant camera

Headless Chromium used the supplied elephant clip and the licensed cattle clip as camera inputs at a mobile viewport. The positive stream displayed the feed and an elephant outline, played one alarm for repeated positive frames, and persisted an acknowledgeable alert. The cattle stream produced no alarm or alert. Test sound, stopping the stream and releasing the camera passed. Physical phone camera and speaker behavior remain unverified.

API integration checks verified JPEG limits, duplicate suppression, alert re-arming, one active session, alert persistence and explicit session closure. The deployed private preview passed a negative camera smoke test. The recorded upload endpoint returned 404, and the existing elephant alert and its archived job link remained accessible.

The DroidCam follow-up used a simulated virtual-camera choice in Chromium. The browser selected the requested device ID, drew both real clips in the canvas preview and played the elephant alarm. A solid-green test stream stopped monitoring and sent zero detection frames. The physical DroidCam connection remains unverified.

The window-sharing fallback used Chromium's actual application-window capture on an isolated Linux display. A window playing the elephant clip appeared in the preview, produced an elephant box and audible alert, and stopped sharing on request. Separate tests confirmed that choosing a full display or browser tab releases the track before monitoring and that canceling the picker returns to the start controls.

The latency follow-up measured an 8.17-second cold first frame in the previous worker. With startup warm-up, the first real elephant JPEG in three fresh sessions took 281, 592 and 326 milliseconds through the local API. During application-window capture, successive requests were 389–414 milliseconds apart in the normal playback run. These timings were measured in Cloud and exclude network latency from the user's device.

Chromium rendered one three-pulse alarm for the window-shared elephant clip. With the browser's audio context deliberately suspended after sharing, the alert appeared with no audio and **Test sound** played the pending alarm once after playback was re-enabled. Both runs measured the browser's audio output.

The repeat-alarm check used real elephant and cattle frames through the shared-window flow and the local detector with a separate test database. The prior build saved a second sighting silently after Chromium's audio context was closed. The updated build rendered one alarm for each of four distinct alerts in a single session. It verified initial playback, automatic recovery after closure and temporary suspension, and recovery through **Test sound** when playback required a click.

## Five-label preview

The refit reused the original image embeddings and the byte-identical 80/20 split of 1,849 training photos and 462 test photos. The model head was reproducible. The five score thresholds were selected from three training folds before evaluating the held-out photos.

| Label | Score threshold | Correct / held out | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Healthy | 0.56 | 83 / 95 | 89.2% | 87.4% | 88.3% |
| Red Rot | 0.61 | 76 / 104 | 88.4% | 73.1% | 80.0% |
| Rust | 0.57 | 49 / 89 | 90.7% | 55.1% | 68.5% |
| Yellow Leaf | 0.52 | 77 / 99 | 92.8% | 77.8% | 84.6% |
| Mosaic | 0.57 | 52 / 75 | 96.3% | 69.3% | 80.6% |

The preview abstained on 92 photos. It found no usable leaf region in 60 of those, including 24 of 89 Rust photos. The Yellow Leaf result is trained on the supplied Yellow category. Measurements apply to a held-out subset of the same dataset. The split, full confusion matrix and manifest are in `work/fine-tune/all-labels/`.

Headless Chromium verified one held-out upload for each label, the highlighted region, saved disease guidance and the mobile layout. The live preview returned Possible Mosaic for the user's original Mosaic upload. That image matched a training file byte for byte and was excluded from the reported test metrics.

## Initial two-label preview

The supplied archive contained 2,521 photos. Removing 210 exact duplicates left 2,311. A stratified 80/20 split assigned 1,849 to training and 462 to the held-out test. Twenty-one near-duplicate groups stayed within one partition. Both original user test uploads were reserved for the holdout. Collection and plant identifiers were unavailable.

Training used the pinned ImageNet MobileNetV3 backbone, frozen at its published weights, and fitted a small classifier head to 1,627 localized training regions on the Cloud CPU. It used the same leaf crop at training and inference. Three folds within the training split established the Healthy and Red Rot thresholds of 0.56 and 0.61. The run took 6 minutes and 27 seconds.

| Reported label | Correct held-out photos | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: |
| Healthy | 83 / 95 | 89.2% | 87.4% | 88.3% |
| Red Rot | 76 / 104 | 88.4% | 73.1% | 80.0% |

The preview reported 179 of the 462 photos and returned Inconclusive for 283. Sixty photos had no usable region. Seven Mosaic, two Rust and one Yellow photo were incorrectly called Healthy. One Mosaic, five Rust and four Yellow photos were incorrectly called Red Rot. The two original test uploads were correctly classified with scores of 95.0% for Healthy and 95.8% for Red Rot. These results measure performance on a held-out subset of the supplied archive. Field validation from separately collected photos remains open.

The seeded manifest, per-photo results and full confusion matrix are in `work/fine-tune/run/`. The deployed Safetensors head and its integrity manifest are in `models/tuned/`.

Headless Chromium submitted both original photos through the tuned preview. The saved results displayed “No supported disease detected” and “Possible Red Rot” with the reviewed planting-material action. A held-out Mosaic photo returned Inconclusive. Prior history and the narrow viewport passed the same check.

## Verified in Codex Cloud

- The pinned local model artifacts passed checksum verification. YOLO11s reports COCO class 20 as elephant. The localized subject checkpoint reports classes 0 and 1 as diseased and healthy. ConvNeXt loaded all 11 classes in the pinned order.
- A real three-second excerpt from the supplied `Elephant_ANP.mp4` produced a boxed H.264 result and exactly one alert. The first detection was at the start of the clip. A separate real clip of grazing cattle produced no alert. Browser playback, seeking and HTTP byte ranges passed. A variable-frame-rate derivative kept all eight input presentation timestamps in the annotated output.
- A user-provided sugarcane photo produced a normalized image, a region overlay and an inconclusive disease result. Two real photos submitted as test observations for one field appeared side by side with their dates and overlays. The comparison date filter and subject-group isolation passed.
- Headless Chromium verified the upload forms, keyboard submission, result pages, comparison, alert acknowledgement and a 390 px viewport. Physical device camera capture remains unverified.
- The app retained analyses and alert acknowledgement after restart. The API passed concurrent upload idempotency, conflicting replay, corrupt media rejection, cursor binding, expired lease recovery, retry and deletion of the test job's media.

## Photo pilot

The supplied archive contained 2,521 images in five folders. Healthy had 522, RedRot 518, Rust 514, Yellow 505 and Mosaic 462. The photo pilot selected 14 per folder using a fixed random seed and added the licensed external Smut photo below. The archive did not supply farm or collection identifiers, so overlap with model training data and source independence are unknown. The Yellow folder was probed as a candidate for Yellow Leaf Disease. Its folder name alone does not establish that diagnosis.

| Expected result | Photos | Correct named or healthy results | Abstained |
| --- | ---: | ---: | ---: |
| Healthy | 14 | 0 | 14 |
| Yellow Leaf Disease candidate | 14 | 0 | 14 |
| Smut | 1 | 0 | 1 |
| Other conditions | 42 | — | 40 |

The remaining two photos were labeled Mosaic in the archive, and the pipeline called both Yellow Leaf Disease at the provisional threshold. The pipeline localized 67 of 71 photos. It abstained on 69 of 71 and surfaced zero false Healthy calls. There were no exact duplicate files in the sample, and median per-image processing time was 2.7 seconds in the evaluation process on the Cloud CPU. Healthy, Smut and Yellow Leaf Disease labels remain disabled in the private preview. Red Rot is outside the selected classifier's supported label set. Validation on an independent set with reviewed labels, plant boxes, source groups and distant elephants remains open.

## Follow-up disease results

Re-running the saved leaf regions reproduced Mosaic Virus at 64.5% for the Healthy test photo and Brown Spot at 95.2% for the Red Rot test photo. Resizing the crops directly and testing the full photos also returned unsupported top classes for both examples. The result page keeps these outcomes inconclusive and shows the score under Model details. Headless Chromium verified the change on both saved records.

The pinned Red Rot candidate's model card identifies the [Kaggle Sugarcane Leaf Disease Dataset](https://www.kaggle.com/datasets/nirmalsankalana/sugarcane-leaf-disease-dataset) as its training source. The first six Kaggle file entries matched filenames and byte sizes in the supplied archive. These examples cannot establish independent performance for that candidate. [Candidate model card](https://huggingface.co/rmezapi/sugarcane-diagnosis-swin-tiny/blob/6ffd780792a79d731c1a865a6f93569c8c3169d5/README.md)

## Fixture provenance

- Label pilot and crop comparison used private images from the supplied Sugarcane Leaf Disease Dataset archive. The test field and its two capture dates were entered for comparison testing.
- Positive video used an excerpt from the supplied Elephant archive. The negative excerpt came from [Do Bells Affect Behaviour and Heart Rate Variability in Grazing Dairy Cows?](https://commons.wikimedia.org/wiki/File:Do-Bells-Affect-Behaviour-and-Heart-Rate-Variability-in-Grazing-Dairy-Cows-pone.0131632.s006.ogv), Johns, Patt and Hillmann, CC BY 4.0.
- The external Smut photograph was [Sugar cane smut](https://commons.wikimedia.org/wiki/File:Sugar_cane_smut.jpg), William M. Brown Jr., Bugwood, CC BY 3.0 US.
- The Manzano ZIP contained soil measurement CSVs. Its records were not inputs to any model.

## Commands run

```sh
docker compose up -d --wait
.venv/bin/python workers/ai/setup_models.py
.venv/bin/python workers/ai/worker.py --probe
.venv/bin/python workers/ai/evaluate.py work/fixtures/evaluation.csv
npm run build
API_HOST=0.0.0.0 npm start
node work/smoke.mjs
node work/edge-checks.mjs
node work/restart-checks.mjs
```

The last three commands used session-local verification scripts and private fixtures under `work/`. The setup, probe and evaluation commands are available in the checkout. Git tracks the documented checkout checkpoints and ignores input archives, uploads and generated artifacts. [Model distribution](models/README.md)
