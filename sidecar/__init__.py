"""Local OCR sidecar package split into focused domain modules.

Modules:
- ``sidecar.preprocessing``: PNG decoding, ink cropping, and image scaling.
- ``sidecar.latex_normalizer``: LaTeX style cleanup and expression-side selection.
- ``sidecar.math_eval``: SymPy parsing, quadrature, and isolated evaluation worker.
- ``sidecar.runtime``: Hardware provider selection and ONNX/ML engine lifecycle.
- ``sidecar.orchestrator``: OCR recognition pipeline and stdio JSONL RPC server.
- ``sidecar.protocol``: Typed request/response models aligned with ``protocol.schema.json``.
- ``sidecar.ocr_worker``: Thin CLI entrypoint and backward-compatibility facade.
"""

from .latex_normalizer import clean_latex
from .math_eval import evaluate_latex, evaluate_latex_detailed, warm_math_worker
from .orchestrator import recognize, self_test, serve
from .preprocessing import decode_png, preprocess_for_formula, preprocess_for_text
from .protocol import MathEvalResult, OcrEngine, OcrMode, OcrRequest, OcrResponse
from .runtime import get_runtime_status, load_engine

__all__ = [
    "MathEvalResult",
    "OcrEngine",
    "OcrMode",
    "OcrRequest",
    "OcrResponse",
    "clean_latex",
    "decode_png",
    "evaluate_latex",
    "evaluate_latex_detailed",
    "get_runtime_status",
    "load_engine",
    "preprocess_for_formula",
    "preprocess_for_text",
    "recognize",
    "self_test",
    "serve",
    "warm_math_worker",
]
