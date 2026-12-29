"""Hardware provider selection and ML OCR engine lifecycle management."""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
import logging
import os
from pathlib import Path
import sys
from threading import RLock

PRIMARY_FORMULA_ENGINE = "pix2text"
FORMULA_ENGINES = ("pix2text", "rapid-latex-ocr")
CPU_PROVIDER = "CPUExecutionProvider"
CUDA_PROVIDER = "CUDAExecutionProvider"
DML_PROVIDER = "DmlExecutionProvider"
GPU_PROVIDERS = (CUDA_PROVIDER, DML_PROVIDER)
LOGGER = logging.getLogger("sidecar.ocr_worker")


@dataclass(frozen=True)
class _LoadedEngine:
    recognizer: object
    providers: tuple[str, ...]


_engines: dict[str, _LoadedEngine] = {}
_engine_lock = RLock()


def _requested_device() -> str:
    return os.environ.get("INKOS_OCR_DEVICE", "").strip().lower() or "auto"


def _provider_candidates(device: str, available: list[str]) -> tuple[str, ...]:
    preferences = {
        "auto": GPU_PROVIDERS,
        "gpu": GPU_PROVIDERS,
        "cuda": (CUDA_PROVIDER,),
        "dml": (DML_PROVIDER,),
        "cpu": (),
    }
    if device not in preferences:
        LOGGER.warning("Unknown INKOS_OCR_DEVICE %r. Using auto.", device)
    preferred = preferences.get(device, GPU_PROVIDERS)
    if device in {"gpu", "cuda", "dml"} and not any(p in available for p in preferred):
        LOGGER.warning("OCR device %s is unavailable. Using CPU.", device)
    return (*(provider for provider in preferred if provider in available), CPU_PROVIDER)


def get_runtime_status() -> dict:
    try:
        import onnxruntime as ort
    except (ImportError, OSError):
        available = []
    else:
        available = ort.get_available_providers()
    return {
        "requestedDevice": _requested_device(),
        "availableProviders": available,
        "activeProviders": {name: list(engine.providers) for name, engine in _engines.copy().items()},
        "primaryFormulaEngine": PRIMARY_FORMULA_ENGINE,
    }


@lru_cache(maxsize=1)
def _preload_cuda():
    import onnxruntime as ort

    if sys.platform == "win32" and hasattr(ort, "preload_dlls"):
        try:
            ort.preload_dlls()
        except (OSError, RuntimeError) as exc:
            LOGGER.warning("Could not preload CUDA libraries: %s", exc)


def _session_options(provider: str, *, cpu_mem_arena: bool = True):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = cpu_mem_arena
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.add_session_config_entry("session.inter_op.allow_spinning", "0")
    if provider == DML_PROVIDER:
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    return options


def _provider_options(provider: str) -> dict:
    if provider == CUDA_PROVIDER:
        # Exhaustive autotuning adds startup work for these small OCR crops.
        return {"cudnn_conv_algo_search": "HEURISTIC"}
    return {}


def _model_settings():
    root = Path(os.environ.get("INKOS_OCR_MODEL_DIR", Path(__file__).parent / "models")).resolve()
    offline = os.environ.get("INKOS_OCR_OFFLINE", "").lower() in {"1", "true", "yes"}
    return root, offline


def _load_rapid_engine(engine: str):
    if engine == "rapidocr":
        from rapidocr_onnxruntime import RapidOCR

        recognizer = RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1)
        wrappers = (recognizer.text_det.infer, recognizer.text_cls.infer, recognizer.text_rec.session)
        paths = [wrapper.session._model_path for wrapper in wrappers]
    else:
        import rapid_latex_ocr

        model_root, offline = _model_settings()
        names = {
            "image_resizer_path": "image_resizer.onnx",
            "encoder_path": "encoder.onnx",
            "decoder_path": "decoder.onnx",
            "tokenizer_json": "tokenizer.json",
        }
        provisioned = model_root / engine
        cached = Path(rapid_latex_ocr.__file__).parent / "models"
        paths = {}
        for parameter, filename in names.items():
            for directory in (provisioned, cached):
                path = directory / filename
                if path.is_file():
                    paths[parameter] = path
                    break
            else:
                if offline:
                    raise FileNotFoundError(f"RapidLaTeXOCR model file missing: {filename}")
        recognizer = rapid_latex_ocr.LaTeXOCR(**paths)
        wrappers = (recognizer.image_resizer, recognizer.encoder_decoder.encoder,
                    recognizer.encoder_decoder.decoder.session)
        paths = [recognizer.image_resizer_path, recognizer.encoder_path, recognizer.decoder_path]
    return recognizer, zip(wrappers, paths)


@lru_cache(maxsize=1)
def _configure_torch():
    import torch

    # Formula generation's host-side token operations are small. Avoid a
    # separate Torch thread pool spinning between ONNX calls and requests.
    torch.set_num_threads(1)


def _load_pix2text(provider: str):
    _configure_torch()
    from pix2text.latex_ocr import LatexOCR

    model_root, offline = _model_settings()
    model_dir = model_root / "pix2text" / "mfr"
    if not all((model_dir / name).is_file() for name in (
        "config.json", "encoder_model.onnx", "decoder_model.onnx", "tokenizer.json",
        "preprocessor_config.json",
    )):
        from huggingface_hub import snapshot_download

        model_dir = snapshot_download(
            "breezedeus/pix2text-mfr-1.5",
            revision="1cef9f0bdcd6a4c63df7de1311fb0894593340cc",
            cache_dir=model_root / "huggingface",
            local_files_only=offline,
            allow_patterns=["*.onnx", "*.json"],
        )

    recognizer_class = LatexOCR
    if provider == CUDA_PROVIDER:
        from optimum.onnxruntime import ORTModelForVision2Seq
        from torch import device as torch_device
        from transformers import TrOCRProcessor

        class CudaLatexOCR(LatexOCR):
            def _init_model(self, model_backend, model_dir, more_processor_config, more_model_config):
                processor = TrOCRProcessor.from_pretrained(model_dir, **more_processor_config)
                model = ORTModelForVision2Seq.from_pretrained(
                    model_dir, use_cache=False, use_io_binding=False, **more_model_config,
                )
                # Optimum's model.to('cpu') switches the execution provider.
                # Keep ORT on CUDA and use host tensors for Torch generation.
                for part in model.parts:
                    part._device = torch_device(self.device)
                return model, processor

        recognizer_class = CudaLatexOCR

    return recognizer_class(
        model_name="mfr-1.5",
        model_backend="onnx",
        device="cpu",
        model_dir=str(model_dir),
        more_model_configs={"local_files_only": True, "provider": provider,
                            "provider_options": _provider_options(provider),
                            "session_options": _session_options(provider)},
        more_processor_configs={"local_files_only": True, "use_fast": False},
    )


def _initialize_engine(engine: str, provider: str) -> _LoadedEngine:
    import onnxruntime as ort

    if provider == CUDA_PROVIDER:
        _preload_cuda()
    if engine == PRIMARY_FORMULA_ENGINE:
        recognizer = _load_pix2text(provider)
        sessions = [part.session for part in recognizer.model.parts]
    else:
        recognizer, wrappers = _load_rapid_engine(engine)
        sessions = []
        # The pinned wrappers lack a session-options hook. Keep their model
        # setup and replace only their ONNX sessions, including on CPU.
        for wrapper, path in wrappers:
            wrapper.session = ort.InferenceSession(
                str(path), sess_options=_session_options(provider, cpu_mem_arena=False),
                providers=[(provider, _provider_options(provider))],
            )
            sessions.append(wrapper.session)

    providers = tuple(dict.fromkeys(p for session in sessions for p in session.get_providers()))
    if any(session.get_providers()[:1] != [provider] for session in sessions):
        raise RuntimeError(f"ONNX Runtime did not initialize {provider} for every {engine} session")
    for session in sessions:
        # Keep ORT's CPU kernel placement, but handle session-level fallback
        # here so every session in an engine and its reported status agree.
        session.disable_fallback()
    return _LoadedEngine(recognizer, providers)


def load_engine(engine: str):
    if engine not in ("rapidocr", *FORMULA_ENGINES):
        raise ValueError("Unsupported OCR engine")
    with _engine_lock:
        if engine not in _engines:
            import onnxruntime as ort

            for provider in _provider_candidates(_requested_device(), ort.get_available_providers()):
                try:
                    _engines[engine] = _initialize_engine(engine, provider)
                except Exception as exc:
                    if provider == CPU_PROVIDER:
                        raise
                    LOGGER.warning("OCR engine %s could not initialize %s: %s", engine, provider, exc)
                else:
                    break
        return _engines[engine].recognizer


def _run_engine(engine, inference):
    recognizer = load_engine(engine)
    try:
        return inference(recognizer)
    except Exception as exc:
        with _engine_lock:
            active = _engines.get(engine)
            if active is None or (active.recognizer is recognizer and active.providers[0] == CPU_PROVIDER):
                raise
            if active.recognizer is recognizer:
                LOGGER.warning("OCR engine %s failed on %s. Retrying on CPU: %s",
                               engine, active.providers[0], exc)
                _engines[engine] = _initialize_engine(engine, CPU_PROVIDER)
            cpu_recognizer = _engines[engine].recognizer
        return inference(cpu_recognizer)
