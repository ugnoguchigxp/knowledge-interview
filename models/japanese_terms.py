"""Find plausible homophones. Selection in context is left to the LLM."""
import json
import re
import sys
import unicodedata as ud
from collections import Counter
from functools import lru_cache

from pykakasi import kakasi


def terms(text):
    return re.findall(r"[一-鿿々ァ-ヺー]{2,20}", text)


def suggestions(req):
    converter = kakasi()

    @lru_cache(maxsize=12000)
    def sound(term):
        reading = "".join(t["hira"] for t in converter.convert(term))
        return "".join(c for c in ud.normalize("NFD", reading) if ud.category(c) != "Mn")

    counts = Counter(word for sentence in req["lines"] for word in terms(sentence))
    sources = set(terms(req["reference"]))
    index = {}
    for target in sorted(sources.union(t for t, n in counts.items() if n > 1)):
        key = sound(target)
        if len(key) >= 3:
            index.setdefault(key, []).append(target)
    pairs = []
    for term in req.get("glossary", []):
        if term["reading"]:
            index.setdefault(sound(term["reading"]), []).append(term["spelling"])
    for i, text in enumerate(req["lines"]):
        for word in dict.fromkeys(terms(text)):
            if word in sources:
                continue
            src = sound(word)
            for dst in index.get(src, []):
                if dst != word and (dst in sources or counts[dst] > counts[word]):
                    pairs.append([i, word, dst])
    return pairs


if __name__ == "__main__":
    print(json.dumps(suggestions(json.load(sys.stdin)), ensure_ascii=False))
