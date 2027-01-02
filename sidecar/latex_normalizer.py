"""LaTeX normalization, style unwrapping, and expression-side selection."""

from __future__ import annotations

import re

_SYNTAX_ERROR = "公式语法不完整或含不支持的符号，无法解析"
_UNICODE_MATH = str.maketrans({
    "−": "-",
    "×": r"\times ",
    "÷": r"\div ",
    "·": r"\cdot ",
    "∫": r"\int ",
    "∑": r"\sum ",
    "π": r"\pi ",
    "∞": r"\infty ",
})

_FUNCTION_NAMES = (
    "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
    "sin", "cos", "tan", "sec", "csc", "cot", "log", "ln", "exp",
)
_FUNCTION_SET = frozenset(_FUNCTION_NAMES)
_SPACED_FUNCTION = re.compile(
    r"(?<![A-Za-z\\])("
    + "|".join(r"\s*".join(name) for name in _FUNCTION_NAMES)
    + r")(?![A-Za-z])"
)
_SYMBOL_STYLE = re.compile(
    r"\\\\|\\(mathrm|mathbf|textsc|text|operatorname)\s*\{((?:[^{}\\]|\\[,;! ]|\{[A-Za-z0-9+\-.,\s]+\})*)\}"
)
_PLAIN_NUMBER = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")


class _Unsolvable(ValueError):
    pass


def _replace_style_token(match: re.Match[str]) -> str:
    command = match[1]
    if not command:
        return match[0]
    inner = match[2].strip()
    if not inner:
        return " "
    if command == "operatorname":
        compact = re.sub(r"\\[,;! ]|\s+", "", inner)
        if compact in _FUNCTION_SET:
            return f" \\{compact} "
    return f" {inner} "


def _normalize_symbol_styles(latex: str) -> str:
    # Pix2Text often wraps variables, differentials, or spaced function names
    # in font/operator commands. Keep adjacent tokens separated when unwrapping.
    normalized = _SYMBOL_STYLE.sub(_replace_style_token, latex)
    return _SPACED_FUNCTION.sub(
        lambda match: " \\" + "".join(match[1].split()) + " ",
        normalized,
    )


def clean_latex(latex: str) -> str:
    latex = re.sub(r"\\displaystyle(?![A-Za-z])\s*", "", latex).strip()
    for start, end in (("$$", "$$"), ("$", "$"), (r"\(", r"\)"), (r"\[", r"\]")):
        if len(latex) >= len(start) + len(end) and latex.startswith(start) and latex.endswith(end):
            latex = latex[len(start):-len(end)].strip()
            break
    latex = re.sub(r"[\s~]+", " ", _normalize_symbol_styles(latex)).strip()
    latex = re.sub(r"(?<=\d)[ \t]+(?=\d)", "", latex)
    if re.search(r"\\int(?![A-Za-z])", latex):
        latex = re.sub(r"(?<![A-Za-z\\])d\s+([A-Za-z])(?=[\s=,.;)}\]]|$)", r"d\1", latex)
    return latex


def _is_plain_constant_or_number(segment: str) -> bool:
    return bool(_PLAIN_NUMBER.fullmatch(segment.strip()))


def _is_single_lhs_identifier(segment: str) -> bool:
    segment = clean_latex(segment).replace(" ", "")
    identifier = r"(?:\\[A-Za-z]+|[A-Za-z]|[\u0370-\u03ff])(?:_\{?[A-Za-z0-9]+\}?)?"
    return bool(re.fullmatch(rf"{identifier}(?:\({identifier}\))?", segment))


def _select_expression_segment(segments: list[str]) -> str:
    non_empty = [segment.strip() for segment in segments if segment.strip()]
    if not non_empty:
        return ""
    if len(non_empty) == 1:
        return non_empty[0]
    if segments[-1].strip() == "":
        return non_empty[-1]
    if len(non_empty) >= 3:
        last = non_empty[-1]
        previous = non_empty[-2]
        if (_is_plain_constant_or_number(last)
                and not _is_plain_constant_or_number(previous)
                and not _is_single_lhs_identifier(previous)):
            return previous
        return last

    left, right = non_empty
    if _is_single_lhs_identifier(left) and not _is_single_lhs_identifier(right):
        return right
    return left


def _expression_side(latex):
    latex = latex.strip().translate(_UNICODE_MATH)
    for opening, closing in (("$$", "$$"), ("$", "$"), (r"\(", r"\)"), (r"\[", r"\]")):
        if latex.startswith(opening):
            if len(latex) < len(opening + closing) or not latex.endswith(closing):
                raise SyntaxError(_SYNTAX_ERROR)
            latex = latex[len(opening):-len(closing)].strip()
            break
    latex = re.sub(r"\\(?:displaystyle|textstyle|left|right)\b", "", latex)
    delimiters = []
    segments = []
    segment_start = 0
    for index, char in enumerate(latex):
        if char in "{([":
            delimiters.append(char)
            if len(delimiters) > 12:
                raise _Unsolvable()
        elif char in "})]":
            if not delimiters or delimiters.pop() != {"}": "{", ")": "(", "]": "["}[char]:
                raise SyntaxError(_SYNTAX_ERROR)
        elif (char == "=" and not delimiters
              and (index == 0 or latex[index - 1] not in "<>!")
              and (index + 1 == len(latex) or latex[index + 1] != "=")):
            segments.append(latex[segment_start:index])
            segment_start = index + 1
    if delimiters:
        raise SyntaxError(_SYNTAX_ERROR)
    segments.append(latex[segment_start:])
    latex = _select_expression_segment(segments)
    latex = clean_latex(latex)
    return re.sub(r"\\(?:qquad|quad)\b|\\[,;! ]|[\s~]+", " ", latex).strip()
