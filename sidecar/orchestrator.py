"""OCR recognition orchestration and stdio JSONL RPC transport."""

from __future__ import annotations

import argparse
import base64
from contextlib import redirect_stdout
import io
import json
import re
import sys
from typing import TYPE_CHECKING, Any
import unicodedata

from . import latex_normalizer, math_eval, preprocessing, protocol, runtime

if TYPE_CHECKING:
    from PIL import Image


_BAR = r"(?:\||\\vert(?![A-Za-z]))"
_BARE_BAR_OPERANDS = re.compile(rf"(?:^|[=+*/-])\s*{_BAR}\s*[+*/-]\s*{_BAR}\s*(?=[=+*/-]|$)")


def _infer_formula(image: Image.Image, engine: str) -> str:
    return runtime._run_engine(engine, lambda recognizer: _predict_formula(image, engine, recognizer))


def _predict_formula(image: Image.Image, engine: str, recognizer) -> str:
    if engine == "pix2text":
        from PIL import ImageOps

        pad = preprocessing.FORMULA_PADDING
        ink = image.crop((pad, pad, image.width - pad, image.height - pad))
        # MFR-1.5 resizes to 384x384; keep side margins minimal so wide
        # handwritten expressions retain horizontal resolution across the grid.
        margin = max(2, round(ink.height * 0.02))
        wide = ImageOps.expand(ink, border=(margin, margin), fill="white")
        latex = latex_normalizer.clean_latex(recognizer.recognize(wide)["text"])
        if _BARE_BAR_OPERANDS.search(latex):
            # Retry when a vertical stroke was read as a bar standing alone
            # beside an operator. Extra vertical space changes its proportions.
            tall = ImageOps.expand(ink, border=(round(ink.width * 0.12), round(ink.height * 0.75)), fill="white")
            alternative = latex_normalizer.clean_latex(recognizer.recognize(tall)["text"])
            if _looks_like_math(alternative) and not _BARE_BAR_OPERANDS.search(alternative):
                return alternative
        return latex

    import numpy as np

    prediction, _elapsed = recognizer(np.asarray(image))
    return latex_normalizer.clean_latex(prediction)


def _recognize_formula(image: Image.Image, preferred_engine: str) -> str:
    prepared = preprocessing.preprocess_for_formula(image)
    if prepared.getextrema()[0] == (255, 255):
        return ""
    failures = []
    for engine in (preferred_engine, *(name for name in runtime.FORMULA_ENGINES if name != preferred_engine)):
        try:
            latex = _infer_formula(prepared, engine)
        except Exception as exc:
            runtime.LOGGER.warning("Formula OCR engine %s failed: %s", engine, exc)
            failures.append(exc)
        else:
            if latex:
                return latex
    if len(failures) == len(runtime.FORMULA_ENGINES):
        raise FileNotFoundError("Local formula OCR engines are unavailable") from failures[-1]
    return ""


def _recognize_text(image: Image.Image) -> str:
    import numpy as np

    prepared = preprocessing.preprocess_for_text(image)
    if prepared.getextrema()[0] == (255, 255):
        return ""
    bgr = np.asarray(prepared)[:, :, ::-1].copy()
    items, _elapsed = runtime._run_engine("rapidocr", lambda recognizer: recognizer(bgr))
    lines = []
    last_top = last_bottom = 0
    for box, text, _score in items or []:
        text = text.strip()
        if not text:
            continue
        top = min(point[1] for point in box)
        bottom = max(point[1] for point in box)
        overlap = min(bottom, last_bottom) - max(top, last_top)
        same_line = lines and overlap > 0.5 * min(bottom - top, last_bottom - last_top)
        if same_line:
            lines[-1].append(text)
        else:
            lines.append([text])
        last_top, last_bottom = top, bottom
    return "\n".join(" ".join(line) for line in lines)


def _looks_like_math(latex: str) -> bool:
    if re.search(r"\\(?:int|sum|prod|frac|dfrac|sqrt|lim|partial|begin|det)(?![A-Za-z])", latex):
        return True
    operator = r"\\(?:cdot|times|div|leq|geq|neq)(?![A-Za-z])"
    if not re.search(rf"[+*/=^_<>×÷−-]|{operator}", latex):
        return False
    variables = re.sub(rf"{operator}|\\(?:pi|alpha|beta|theta)(?![A-Za-z])", " x ", latex)
    return not re.search(r"[A-Za-z]{2,}", variables) and bool(re.search(r"[A-Za-z0-9]", variables))


def _recognize_auto(image: Image.Image, engine: str) -> tuple[str, str]:
    text_error = None
    try:
        text = _recognize_text(image)
    except (ImportError, FileNotFoundError) as exc:
        text_error = exc
        text = ""

    normalized_text = unicodedata.normalize("NFKC", text)
    has_math_hint = re.search(r"[∫∑√=^_+×÷]", normalized_text)
    # Preserve detected words unless the text recognizer also sees math symbols.
    if not has_math_hint and re.search(r"[^\W\d_]{3,}", normalized_text):
        return text, ""

    try:
        latex = _recognize_formula(image, engine)
    except FileNotFoundError:
        if text_error:
            raise text_error
        return text, ""
    if _looks_like_math(latex):
        return latex, latex
    return text or latex, ""


def recognize(request: protocol.OcrRequest | dict[str, Any]) -> dict[str, Any]:
    parsed = request if isinstance(request, protocol.OcrRequest) else protocol.OcrRequest.from_dict(request)
    image = preprocessing.decode_png(parsed.image_base64)
    formula_engine = parsed.engine if parsed.engine in runtime.FORMULA_ENGINES else runtime.PRIMARY_FORMULA_ENGINE

    latex: str | None = None
    if parsed.mode == "text" or (parsed.mode is None and parsed.engine == "rapidocr"):
        text = _recognize_text(image)
    elif parsed.mode == "auto" or (parsed.mode is None and parsed.engine == "auto"):
        text, detected_latex = _recognize_auto(image, formula_engine)
        if detected_latex:
            latex = detected_latex
    else:
        latex = _recognize_formula(image, formula_engine)
        text = latex

    eval_status = None
    eval_error = None
    evaluated_payload = None
    if parsed.evaluate is True:
        evaluated = dict(math_eval.evaluate_latex_detailed(latex or ""))
        eval_status = evaluated.pop("evalStatus")
        eval_error = evaluated.pop("evalError")
        if eval_status == "ok":
            evaluated_payload = evaluated

    response = protocol.OcrResponse(
        cluster_id=parsed.cluster_id,
        text=text,
        latex=latex,
        evaluated=evaluated_payload,
        eval_status=eval_status,
        eval_error=eval_error,
    )
    return response.to_dict()


def serve(stdin, stdout, recognize_request=recognize, *, prewarm: bool = False):
    if prewarm:
        math_eval.warm_math_worker()
    for line in stdin:
        request = None
        try:
            request = json.loads(line)
            with redirect_stdout(sys.stderr):
                response = recognize_request(request)
        except Exception as exc:
            cluster_id = request.get("clusterId") if isinstance(request, dict) else None
            response = {"clusterId": cluster_id, "error": str(exc)}
        print(json.dumps(response, ensure_ascii=True), file=stdout, flush=True)


def self_test():
    from PIL import Image

    source = io.BytesIO()
    Image.new("RGB", (16, 8), "white").save(source, format="PNG")
    png = base64.b64encode(source.getvalue()).decode("ascii")
    request = {"clusterId": "C1", "engine": "rapidocr", "imageBase64": png}
    assert preprocessing.decode_png(png).size == (16, 8)
    assert preprocessing.decode_png(preprocessing.PNG_DATA_URL + png).size == (16, 8)
    assert recognize(request) == {"clusterId": "C1", "text": ""}
    output = io.StringIO()
    serve(io.StringIO("invalid\n" + json.dumps(request)), output,
          lambda item: {"clusterId": item["clusterId"], "text": "InkOS"})
    invalid, valid = (json.loads(line) for line in output.getvalue().splitlines())
    assert "error" in invalid and valid == {"clusterId": "C1", "text": "InkOS"}
    print("InkOS OCR worker self-test passed")


def main():
    parser = argparse.ArgumentParser(description="Local JSONL OCR worker used by the InkOS desktop shell and HTTP server.")
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("command", nargs="?", choices=("serve",), default="serve")
    if parser.parse_args().self_test:
        self_test()
    else:
        serve(sys.stdin, sys.stdout, prewarm=True)
