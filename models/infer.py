"""Local model adapters. Accept one JSON request on stdin and emit a tagged JSON line."""

import json
import os
import sys
from pathlib import Path


def device(torch):
    configured = os.environ.get("KI_MODEL_DEVICE")
    if configured:
        return configured
    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def vision(model_id, requests, temporal):
    import torch
    from qwen_vl_utils import process_vision_info
    from transformers import AutoModelForImageTextToText, AutoProcessor

    target = device(torch)
    dtype = torch.float16 if target in ("mps", "cuda") else torch.float32
    model = AutoModelForImageTextToText.from_pretrained(
        model_id, local_files_only=True, attn_implementation="sdpa", dtype=dtype
    ).to(target).eval()
    processor = AutoProcessor.from_pretrained(model_id, local_files_only=True)
    output = []
    for request in requests:
        path = Path(request["path"]).resolve().as_uri()
        if temporal:
            media = {"type": "video", "video": path, "fps": request.get("fps", 2),
                     "min_pixels": 32 * 32, "max_pixels": 384 * 384, "total_pixels": 8192 * 32 * 32}
            instruction = (
                "Locate all visible evidence for this description. Return only a JSON array "
                "of [start, end] pairs in seconds relative to the video. "
                "Use [] if the described event is not visible.\n" + request["query"]
            )
        else:
            media = {"type": "image", "image": path}
            instruction = ("Describe only visible evidence and readable labels that relate to "
                           "this requested observation, in Japanese. Indicate if uncertain.\n" + request["query"])
        messages = [{"role": "user", "content": [media, {"type": "text", "text": instruction}]}]
        text = processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        images, videos, kwargs = process_vision_info(
            messages, image_patch_size=16, return_video_kwargs=True, return_video_metadata=True
        )
        metadata = None
        if videos:
            videos, metadata = map(list, zip(*videos))
        inputs = processor(
            text=text, images=images, videos=videos, video_metadata=metadata,
            do_resize=False, return_tensors="pt", **kwargs
        ).to(target)
        with torch.inference_mode():
            generated = model.generate(**inputs, max_new_tokens=280, do_sample=False)
        output.append(processor.batch_decode(generated[:, inputs.input_ids.shape[1]:], skip_special_tokens=True)[0])
        del inputs, generated
    return output


def align(model_id, entries):
    import torch
    from qwen_asr import Qwen3ForcedAligner

    target = device(torch)
    model = Qwen3ForcedAligner.from_pretrained(
        model_id, dtype=torch.float32 if target == "cpu" else torch.float16,
        device_map=target, local_files_only=True
    )
    output = []
    for entry in entries:
        result = model.align(audio=entry["path"], text=entry["text"], language="Japanese")[0]
        output.append([{"text": item.text, "start": item.start_time, "end": item.end_time} for item in result])
    return output


def text_model(model_id, data, rerank):
    import torch
    from sentence_transformers import CrossEncoder, SentenceTransformer

    target = device(torch)
    if rerank:
        model = CrossEncoder(model_id, device=target, local_files_only=True)
        return model.predict([(data["query"], text) for text in data["texts"]]).tolist()
    model = SentenceTransformer(model_id, device=target, local_files_only=True)
    inputs = ["検索クエリ: " + data["query"]] + ["検索文書: " + text for text in data["texts"]]
    vectors = model.encode(inputs, normalize_embeddings=True)
    return (vectors[1:] @ vectors[0]).tolist()


def visual_search(model_id, entries, rerank):
    if rerank:
        from src.models.qwen3_vl_reranker import Qwen3VLReranker
        model = Qwen3VLReranker(model_name_or_path=model_id, attn_implementation="sdpa")
    else:
        from src.models.qwen3_vl_embedding import Qwen3VLEmbedder
        model = Qwen3VLEmbedder(model_name_or_path=model_id, attn_implementation="sdpa")
    results = []
    for entry in entries:
        documents = [{"image": Path(file).resolve().as_uri()} for file in entry["images"]]
        question = {"text": entry["query"]}
        if rerank:
            scores = model.process({"query": question, "documents": documents})
            results.append([float(score) for score in scores])
        else:
            vectors = model.process([question, *documents])
            results.append((vectors[1:] @ vectors[0]).tolist())
    return results


def ocr(model_dir, paths):
    from paddleocr import PaddleOCR

    root = Path(model_dir)
    engine = PaddleOCR(
        text_detection_model_dir=str(root / "detection"),
        text_recognition_model_dir=str(root / "recognition"),
        use_doc_orientation_classify=False, use_doc_unwarping=False,
        use_textline_orientation=False, device="cpu",
    )
    return [list(next(iter(engine.predict(path))).get("rec_texts", [])) for path in paths]


def vad(model_path, path):
    import torch
    from silero_vad import get_speech_timestamps, read_audio

    model = torch.jit.load(model_path, map_location="cpu")
    return get_speech_timestamps(read_audio(path), model, return_seconds=True, sampling_rate=16000)


def diarize(model_path, path):
    from pyannote.audio import Pipeline

    pipeline = Pipeline.from_pretrained(model_path)
    result = pipeline(path)
    annotation = getattr(result, "speaker_diarization", result)
    return [{"start": turn.start, "end": turn.end, "speaker": speaker}
            for turn, _, speaker in annotation.itertracks(yield_label=True)]


def knowledge(model_id, messages):
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    target = device(torch)
    tokenizer = AutoTokenizer.from_pretrained(model_id, local_files_only=True)
    model = AutoModelForCausalLM.from_pretrained(
        model_id, local_files_only=True,
        dtype=torch.float32 if target == "cpu" else torch.float16,
    ).to(target).eval()
    inputs = tokenizer.apply_chat_template(
        messages, add_generation_prompt=True, enable_thinking=False, tokenize=True,
        return_dict=True, return_tensors="pt",
    ).to(target)
    with torch.inference_mode():
        output = model.generate(**inputs, max_new_tokens=2048, do_sample=False)
    return tokenizer.decode(output[0, inputs["input_ids"].shape[1]:], skip_special_tokens=True)


def knowledge_mlx(model_id, messages):
    from mlx_vlm import generate, load
    from mlx_vlm.prompt_utils import apply_chat_template

    model, processor = load(model_id)
    prompt = apply_chat_template(processor, model.config, messages, num_images=0)
    return generate(model, processor, prompt=prompt, temperature=0.0, max_tokens=2048).text


def main():
    task, model_id = sys.argv[1:]
    request = json.load(sys.stdin)
    if task == "temporal":
        output = vision(model_id, request["requests"], True)
    elif task == "vision":
        output = vision(model_id, request["requests"], False)
    elif task == "align":
        output = align(model_id, request["entries"])
    elif task == "embed":
        output = text_model(model_id, request, False)
    elif task == "rerank":
        output = text_model(model_id, request, True)
    elif task == "visual-embed":
        output = visual_search(model_id, request["entries"], False)
    elif task == "visual-rerank":
        output = visual_search(model_id, request["entries"], True)
    elif task == "ocr":
        output = ocr(model_id, request["paths"])
    elif task == "vad":
        output = vad(model_id, request["path"])
    elif task == "diarize":
        output = diarize(model_id, request["path"])
    elif task == "knowledge":
        output = knowledge(model_id, request["messages"])
    elif task == "knowledge-mlx":
        output = knowledge_mlx(model_id, request["messages"])
    else:
        raise ValueError("Unsupported Ki model operation")
    print("KI_JSON " + json.dumps(output, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
