"""Typed protocol models matching ``sidecar/protocol.schema.json``.

Uses only the Python standard library so the Tauri desktop sidecar can run
without requiring Pydantic or FastAPI to be installed.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

OcrEngine = Literal["rapidocr", "pix2text", "rapid-latex-ocr", "auto"]
OcrMode = Literal["auto", "formula", "text"]
MathEvalStatus = Literal[
    "ok",
    "unsolvable",
    "timeout",
    "syntax_error",
    "uncomputable",
    "parse_error",
    "exact",
    "numeric",
    "symbolic",
]

VALID_OCR_ENGINES: tuple[str, ...] = ("rapidocr", "pix2text", "rapid-latex-ocr", "auto")
VALID_OCR_MODES: tuple[str, ...] = ("auto", "formula", "text")
VALID_EVAL_STATUSES: tuple[str, ...] = (
    "ok",
    "unsolvable",
    "timeout",
    "syntax_error",
    "uncomputable",
    "parse_error",
    "exact",
    "numeric",
    "symbolic",
)


@dataclass(frozen=True)
class OcrRequest:
    cluster_id: str
    image_base64: str
    engine: OcrEngine = "rapidocr"
    mode: OcrMode | None = None
    evaluate: bool | None = None

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> OcrRequest:
        if not isinstance(data, Mapping):
            raise ValueError("Expected an OCR request object")
        cluster_id = data.get("clusterId")
        if not isinstance(cluster_id, str) or not 0 < len(cluster_id) <= 256:
            raise ValueError("Expected a valid cluster ID")
        engine = data.get("engine", "rapidocr")
        if engine not in VALID_OCR_ENGINES:
            raise ValueError("Unsupported OCR engine")
        mode = data.get("mode")
        if mode is not None and mode not in VALID_OCR_MODES:
            raise ValueError("Unsupported OCR mode")
        evaluate = data.get("evaluate")
        if evaluate is not None and not isinstance(evaluate, bool):
            raise ValueError("Expected a boolean evaluate flag")
        image_base64 = data.get("imageBase64")
        return cls(
            cluster_id=cluster_id,
            engine=engine,
            image_base64=image_base64 if isinstance(image_base64, str) else "",
            mode=mode,
            evaluate=evaluate,
        )

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "clusterId": self.cluster_id,
            "engine": self.engine,
            "imageBase64": self.image_base64,
        }
        if self.mode is not None:
            payload["mode"] = self.mode
        if self.evaluate is not None:
            payload["evaluate"] = self.evaluate
        return payload


@dataclass(frozen=True)
class MathEvalResult:
    exact: str | None = None
    numeric: str | None = None
    latex: str | None = None
    approximate: bool | None = None
    eval_status: MathEvalStatus | None = None
    eval_error: str | None = None

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> MathEvalResult:
        return cls(
            exact=data.get("exact"),
            numeric=data.get("numeric"),
            latex=data.get("latex"),
            approximate=data.get("approximate"),
            eval_status=data.get("evalStatus"),
            eval_error=data.get("evalError"),
        )

    def to_dict(self, *, include_null_values: bool = False) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if self.exact is not None or include_null_values:
            payload["exact"] = self.exact
        if self.numeric is not None or include_null_values:
            payload["numeric"] = self.numeric
        if self.latex is not None:
            payload["latex"] = self.latex
        if self.approximate is not None:
            payload["approximate"] = self.approximate
        if self.eval_status is not None:
            payload["evalStatus"] = self.eval_status
            payload["evalError"] = self.eval_error
        return payload


@dataclass(frozen=True)
class OcrResponse:
    cluster_id: str
    text: str
    latex: str | None = None
    evaluated: dict[str, Any] | None = None
    eval_status: MathEvalStatus | None = None
    eval_error: str | None = None
    available: bool | None = None
    engine: OcrEngine | None = None
    detail: str | None = None

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> OcrResponse:
        if not isinstance(data, Mapping):
            raise ValueError("Expected an OCR response object")
        cluster_id = data.get("clusterId")
        if not isinstance(cluster_id, str) or not 0 < len(cluster_id) <= 256:
            raise ValueError("Expected a valid cluster ID")
        text = data.get("text")
        if not isinstance(text, str):
            raise ValueError("Expected OCR response text")
        return cls(
            cluster_id=cluster_id,
            text=text,
            latex=data.get("latex"),
            evaluated=data.get("evaluated"),
            eval_status=data.get("evalStatus"),
            eval_error=data.get("evalError"),
            available=data.get("available"),
            engine=data.get("engine"),
            detail=data.get("detail"),
        )

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"clusterId": self.cluster_id}
        if self.engine is not None:
            payload["engine"] = self.engine
        payload["text"] = self.text
        if self.latex is not None:
            payload["latex"] = self.latex
        if self.available is not None:
            payload["available"] = self.available
        if self.detail is not None:
            payload["detail"] = self.detail
        if self.eval_status is not None:
            payload["evalStatus"] = self.eval_status
            payload["evalError"] = self.eval_error
        if self.evaluated is not None:
            payload["evaluated"] = self.evaluated
        return payload
