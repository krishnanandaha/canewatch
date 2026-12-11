"""Generate Kannada WAV audio with a locally cached AI4Bharat model."""
from contextlib import redirect_stdout
import io
import os
from pathlib import Path
import sys
import textwrap
import wave

CACHE = Path(__file__).resolve().parents[2] / ".data" / "tts-models"
os.environ.setdefault("HF_HOME", str(CACHE))

with redirect_stdout(sys.stderr):
    import numpy as np
    import torch
    from parler_tts import ParlerTTSForConditionalGeneration
    from transformers import AutoTokenizer

MODEL = "ai4bharat/indic-parler-tts"
VOICE = "Anu speaks clearly and at a moderate pace, with no background noise."


def load(device, download=False):
    options = {"cache_dir": CACHE, "local_files_only": not download}
    model = ParlerTTSForConditionalGeneration.from_pretrained(
        MODEL, use_safetensors=True, torch_dtype=torch.float16 if device == "cuda" else torch.float32, **options
    ).to(device).eval()
    prompt_tokenizer = AutoTokenizer.from_pretrained(MODEL, **options)
    description_tokenizer = AutoTokenizer.from_pretrained(model.config.text_encoder._name_or_path, **options)
    return model, prompt_tokenizer, description_tokenizer


@torch.inference_mode()
def synthesize(text, device):
    model, prompt_tokenizer, description_tokenizer = load(device)
    description = description_tokenizer(VOICE, return_tensors="pt").to(device)
    result = io.BytesIO()
    with wave.open(result, "wb") as wav:
        wav.setparams((1, 2, model.config.sampling_rate, 0, "NONE", "not compressed"))
        for phrase in textwrap.wrap(text, width=140, break_long_words=False, break_on_hyphens=False):
            prompt = prompt_tokenizer(phrase, return_tensors="pt").to(device)
            audio = model.generate(
                input_ids=description.input_ids, attention_mask=description.attention_mask,
                prompt_input_ids=prompt.input_ids, prompt_attention_mask=prompt.attention_mask,
                max_new_tokens=1200,
            ).float().cpu().numpy().reshape(-1)
            wav.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
    return result.getvalue()


if __name__ == "__main__":
    if "--download" in sys.argv:
        load("cpu", download=True)
    else:
        text = sys.stdin.buffer.read().decode("utf-8").strip()
        device = "cuda" if torch.cuda.is_available() else "cpu"
        with redirect_stdout(sys.stderr):
            try:
                audio = synthesize(text, device)
            except torch.cuda.OutOfMemoryError:
                if device == "cpu":
                    raise
                audio = None
            if audio is None:
                torch.cuda.empty_cache()
                device = "cpu"
                audio = synthesize(text, device)
        print(f"tts_device={device}", file=sys.stderr)
        sys.stdout.buffer.write(audio)
