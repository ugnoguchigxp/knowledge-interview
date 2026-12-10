"""Download pinned public model artifacts for offline use."""
import argparse

from huggingface_hub import snapshot_download


MODELS = {
    "temporal": ("MCG-NJU/TimeLens2-2B", "10a779b6ef6fc8ad41367db2d1eb6779ca84995a"),
    "search": ("cl-nagoya/ruri-v3-310m", "18b60fb8c2b9df296fb4212bb7d23ef94e579cd3"),
    "align": ("Qwen/Qwen3-ForcedAligner-0.6B", "c7cbfc2048c462b0d63a45797104fc9db3ad62b7"),
    "mlx": ("mlx-community/Qwen3-VL-4B-Instruct-4bit", "2fd8dacbdb8f1e54b8c005f081ec5bf79c56376b"),
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("models", nargs="+", choices=tuple(MODELS))
    for name in parser.parse_args().models:
        repository, revision = MODELS[name]
        path = snapshot_download(
            repository, revision=revision, token=False, max_workers=2,
            allow_patterns=["*.json", "*.safetensors", "*.txt", "*.model", "*.jinja", "*.md"],
        )
        print(f"{name}: {path}", flush=True)


if __name__ == "__main__":
    main()
