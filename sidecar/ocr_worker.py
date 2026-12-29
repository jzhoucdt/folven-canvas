"""Local JSONL OCR worker CLI entrypoint and backward-compatibility facade.

Install server/requirements-ocr.txt. The Pix2Text MFR-1.5 formula model can
be pre-provisioned in pix2text/mfr/ with its ONNX files and tokenizer.
RapidLaTeXOCR accepts rapid-latex-ocr/{encoder,decoder,image_resizer}.onnx
and rapid-latex-ocr/tokenizer.json under the same model directory.

INKOS_OCR_MODEL_DIR defaults to models/ alongside this script.
INKOS_OCR_OFFLINE=1 restricts formula OCR to pre-provisioned or cached files.
INKOS_OCR_DEVICE selects auto, gpu, cuda, dml, or cpu (default auto).

Compatibility facade note:
This module re-exports public and private symbols from the five domain modules
(``preprocessing``, ``latex_normalizer``, ``math_eval``, ``runtime``, and
``orchestrator``) plus ``protocol``, propagating attribute reads/writes so
existing callers and monkeypatches in ``server/tests/`` continue working.
Follow-up cleanup: migrate test monkeypatches in ``server/tests/`` directly to
the owning domain modules, then narrow this facade to public entrypoints only.
"""

from __future__ import annotations

from pathlib import Path
import sys
import types

if __package__ in (None, ""):
    _PACKAGE_PARENT = str(Path(__file__).resolve().parent.parent)
    if _PACKAGE_PARENT not in sys.path:
        sys.path.insert(0, _PACKAGE_PARENT)

from sidecar import (
    latex_normalizer as _latex_normalizer,
    math_eval as _math_eval,
    orchestrator as _orchestrator,
    preprocessing as _preprocessing,
    protocol as _protocol,
    runtime as _runtime,
)

_SYMBOL_OWNERS: dict[str, types.ModuleType] = {}

for _module, _names in (
    (
        _preprocessing,
        (
            "MAX_IMAGE_EDGE",
            "MAX_IMAGE_BASE64",
            "PNG_DATA_URL",
            "FORMULA_PADDING",
            "decode_png",
            "_ink_crop",
            "_prepare",
            "preprocess_for_formula",
            "preprocess_for_text",
        ),
    ),
    (
        _latex_normalizer,
        (
            "_SYNTAX_ERROR",
            "_UNICODE_MATH",
            "_FUNCTION_NAMES",
            "_FUNCTION_SET",
            "_SPACED_FUNCTION",
            "_SYMBOL_STYLE",
            "_PLAIN_NUMBER",
            "_Unsolvable",
            "_replace_style_token",
            "_normalize_symbol_styles",
            "clean_latex",
            "_is_plain_constant_or_number",
            "_is_single_lhs_identifier",
            "_select_expression_segment",
            "_expression_side",
        ),
    ),
    (
        _math_eval,
        (
            "MAX_LATEX_LENGTH",
            "MAX_LATEX_OPERATIONS",
            "_EVALUATION_SECONDS",
            "_MATH_STARTUP_SECONDS",
            "_SYMBOLIC_INTEGRAL_SECONDS",
            "_MAX_QUADRATURE_EVALUATIONS",
            "_UNSOLVABLE_ERROR",
            "_INTEGRAL_ERROR",
            "_INDEFINITE_ERROR",
            "_LIMIT_ERROR",
            "_SPECIAL_FUNCTIONS",
            "_COMMANDS",
            "_MATRIX",
            "_HIGHER_DERIVATIVE",
            "_BudgetExpired",
            "_MathWorker",
            "_math_lock",
            "_math_worker",
            "_compact_trig",
            "_pow_depth",
            "_check_nested_power",
            "_run_before",
            "_expand_derivative",
            "_replace_constants",
            "_parse_scalar",
            "_parse_matrix",
            "_numeric_value",
            "_is_finite_real",
            "_finite_integral_bounds",
            "_quadrature",
            "_integral_value",
            "_format_evaluation",
            "_evaluation_failure",
            "_timeout_result",
            "_evaluate_latex_in_worker",
            "_close_math_worker",
            "_warm_math_worker",
            "warm_math_worker",
            "_serve_math_worker",
            "evaluate_latex_detailed",
            "evaluate_latex",
        ),
    ),
    (
        _runtime,
        (
            "PRIMARY_FORMULA_ENGINE",
            "FORMULA_ENGINES",
            "CPU_PROVIDER",
            "CUDA_PROVIDER",
            "DML_PROVIDER",
            "GPU_PROVIDERS",
            "LOGGER",
            "_LoadedEngine",
            "_engines",
            "_engine_lock",
            "_requested_device",
            "_provider_candidates",
            "get_runtime_status",
            "_preload_cuda",
            "_session_options",
            "_provider_options",
            "_load_rapid_engine",
            "_model_settings",
            "_configure_torch",
            "_load_pix2text",
            "_initialize_engine",
            "load_engine",
            "_run_engine",
        ),
    ),
    (
        _orchestrator,
        (
            "_BAR",
            "_BARE_BAR_OPERANDS",
            "_infer_formula",
            "_predict_formula",
            "_recognize_formula",
            "_recognize_text",
            "_looks_like_math",
            "_recognize_auto",
            "recognize",
            "serve",
            "self_test",
            "main",
        ),
    ),
    (
        _protocol,
        (
            "OcrEngine",
            "OcrMode",
            "MathEvalStatus",
            "OcrRequest",
            "OcrResponse",
            "MathEvalResult",
        ),
    ),
):
    for _name in _names:
        _SYMBOL_OWNERS[_name] = _module

__all__ = sorted(name for name in _SYMBOL_OWNERS if not name.startswith("_"))

_THIS_MODULE = sys.modules[__name__]
for _symbol_name, _owner_module in _SYMBOL_OWNERS.items():
    _THIS_MODULE.__dict__[_symbol_name] = getattr(_owner_module, _symbol_name)


class _CompatFacadeModule(types.ModuleType):
    def __getattribute__(self, name: str):
        if name != "_SYMBOL_OWNERS":
            owner = _SYMBOL_OWNERS.get(name)
            if owner is not None:
                return getattr(owner, name)
        return super().__getattribute__(name)

    def __setattr__(self, name: str, value):
        owner = _SYMBOL_OWNERS.get(name)
        if owner is not None:
            setattr(owner, name, value)
        super().__setattr__(name, value)

    def __delattr__(self, name: str):
        owner = _SYMBOL_OWNERS.get(name)
        if owner is not None:
            delattr(owner, name)
        super().__delattr__(name)

    def __dir__(self):
        return sorted(set(super().__dir__()) | set(_SYMBOL_OWNERS))


_THIS_MODULE.__class__ = _CompatFacadeModule


if __name__ == "__main__":
    if sys.argv[1:] == ["--evaluate-worker"]:
        _math_eval._serve_math_worker()
    else:
        _orchestrator.main()
