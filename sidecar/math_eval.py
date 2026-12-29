"""SymPy LaTeX evaluation, numerical quadrature fallback, and isolated worker pool."""

from __future__ import annotations

import atexit
from contextlib import redirect_stdout
from decimal import Decimal, InvalidOperation
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import subprocess
import sys
from threading import Lock, Thread, Timer
from time import monotonic

from . import latex_normalizer
from .latex_normalizer import _SYNTAX_ERROR, _Unsolvable

MAX_LATEX_LENGTH = 512
MAX_LATEX_OPERATIONS = 40
_EVALUATION_SECONDS = 1.65
_MATH_STARTUP_SECONDS = 12
_SYMBOLIC_INTEGRAL_SECONDS = 0.85
_MAX_QUADRATURE_EVALUATIONS = 6000
_UNSOLVABLE_ERROR = "暂无法求得该算式的值"
_INTEGRAL_ERROR = "数值积分超时或发散，暂无法求值"
_INDEFINITE_ERROR = "该不定积分无初等解析解，暂无法求值"
_LIMIT_ERROR = "极限不存在或发散，暂无法求值"
_SPECIAL_FUNCTIONS = (
    "erf erfc erfi Si Ci Shi Chi fresnels fresnelc Ei li expint gamma lowergamma uppergamma "
    "polylog hyper meijerg besselj bessely besseli besselk elliptic_k elliptic_e elliptic_f "
    "elliptic_pi LambertW zeta Integral RootSum CRootOf"
).split()
_COMMANDS = frozenset(
    "frac dfrac tfrac binom sqrt int partial sum lim to rightarrow longrightarrow sin cos tan sec csc cot arcsin "
    "arccos arctan sinh cosh tanh log lg ln exp pi infty times cdot div overline "
    "alpha beta gamma delta epsilon theta lambda mu rho sigma tau phi psi omega "
    "Gamma Delta Theta Lambda Sigma Phi Psi Omega lfloor rfloor lceil rceil".split()
)
_MATRIX = re.compile(
    r"(?P<prefix>\\det\s*|\|\s*)?\\begin\{(?P<kind>[pbvBV]?matrix)\}"
    r"(?P<body>.+?)\\end\{(?P=kind)\}(?P<bar>\s*\|)?",
    re.DOTALL,
)
_HIGHER_DERIVATIVE = re.compile(
    r"\\(?:frac|dfrac|tfrac)\s*\{\s*(?P<operator>d|\\partial)\s*\^\s*"
    r"(?:\{(?P<braced>\d+)\}|(?P<bare>\d))\s*\}\s*"
    r"\{\s*(?P=operator)\s*(?P<variable>[A-Za-z])\s*\^\s*"
    r"(?:\{(?P<denominator_braced>\d+)\}|(?P<denominator_bare>\d))\s*\}"
)


def _compact_trig(expr, sympy, *, final=False):
    # Keep optional simplification within the evaluator's operation budget.
    operations = expr.count_ops()
    if not 0 < operations <= MAX_LATEX_OPERATIONS:
        return expr
    try:
        candidate = sympy.trigsimp(sympy.simplify(expr) if final else expr)
        if candidate.count_ops() <= operations and len(str(candidate)) <= len(str(expr)):
            return candidate
    except Exception:
        # Preserve a usable expression if the optional simplifier fails.
        pass
    return expr


def _pow_depth(node, sympy) -> int:
    if isinstance(node, sympy.Pow):
        return 1 + max(_pow_depth(arg, sympy) for arg in node.args)
    return max((_pow_depth(arg, sympy) for arg in getattr(node, "args", ())), default=0)


def _check_nested_power(node, exponent, sympy) -> None:
    if abs(exponent) <= 1:
        return
    inner_powers = []
    for power in node.base.atoms(sympy.Pow):
        if power.exp.is_number:
            inner_exponent = power.exp.doit()
            if inner_exponent.is_real and abs(inner_exponent) > 1:
                inner_powers.append(inner_exponent)
    if not inner_powers:
        return
    if not node.free_symbols:
        if any(abs(exponent * inner) > 64 for inner in inner_powers):
            raise _Unsolvable()
        return
    if abs(exponent) > 12 or any(abs(exponent * inner) > 36 for inner in inner_powers):
        raise _Unsolvable()


class _BudgetExpired(BaseException):
    """Unwind SymPy even if an integration method catches Exception."""


def _run_before(deadline, operation, *args, **kwargs):
    previous_trace = sys.gettrace()
    events = 0

    def check_time(frame, event, arg):
        nonlocal events
        events += 1
        if events % 32 == 0 and monotonic() >= deadline:
            raise _BudgetExpired()
        return check_time

    if monotonic() >= deadline:
        raise _BudgetExpired()
    sys.settrace(check_time)
    try:
        result = operation(*args, **kwargs)
        if monotonic() >= deadline:
            raise _BudgetExpired()
        return result
    finally:
        sys.settrace(previous_trace)


def _expand_derivative(match):
    order = int(match["braced"] or match["bare"])
    if order != int(match["denominator_braced"] or match["denominator_bare"]):
        raise SyntaxError(_SYNTAX_ERROR)
    if not 1 <= order <= 6:
        raise _Unsolvable()
    operator, variable = match.group("operator", "variable")
    return (rf"\frac{{{operator}}}{{{operator} {variable}}}" + " ") * order


def _replace_constants(node, constants, sympy):
    if not node.args:
        return constants.get(node, node)
    if isinstance(node, (sympy.Integral, sympy.Sum, sympy.Limit, sympy.Derivative)):
        if isinstance(node, sympy.Derivative):
            variables = node.variables
        elif isinstance(node, sympy.Limit):
            variables = (node.args[1],)
        else:
            variables = node.variables
        scoped = {key: value for key, value in constants.items() if key not in variables}
        body = _replace_constants(node.args[0], scoped, sympy)
        if isinstance(node, sympy.Limit):
            variable, point, direction = node.args[1:]
            return sympy.Limit(body, variable, _replace_constants(point, constants, sympy), direction)
        if isinstance(node, sympy.Derivative):
            return sympy.Derivative(body, *node.variable_count)
        limits = [
            (variable, *(_replace_constants(bound, constants, sympy) for bound in bounds))
            for variable, *bounds in node.limits
        ]
        return node.func(body, *limits)
    args = tuple(_replace_constants(arg, constants, sympy) for arg in node.args)
    if args == node.args:
        return node
    if isinstance(node, (sympy.Add, sympy.Mul, sympy.Pow)):
        return node.func(*args, evaluate=False)
    return node.func(*args)


def _parse_scalar(latex, sympy, parse_latex):
    if not re.fullmatch(r"[A-Za-z0-9\\{}()[\].,+*/^_=!|' -]+", latex):
        raise SyntaxError(_SYNTAX_ERROR)
    if set(re.findall(r"\\([A-Za-z]+)", latex)) - _COMMANDS:
        raise SyntaxError(_SYNTAX_ERROR)
    if re.search(r"\d{9}", latex):
        raise _Unsolvable()

    try:
        expr = parse_latex(_HIGHER_DERIVATIVE.sub(_expand_derivative, latex), strict=True)
    except (SyntaxError, _Unsolvable):
        raise
    except Exception as exc:
        raise SyntaxError(_SYNTAX_ERROR) from exc
    if not isinstance(expr, sympy.Expr):
        raise SyntaxError(_SYNTAX_ERROR)
    if expr.count_ops() > MAX_LATEX_OPERATIONS:
        raise _Unsolvable()

    constants = {sympy.Symbol("pi"): sympy.pi, sympy.Symbol("e"): sympy.E}
    constants.update({literal: sympy.Rational(str(literal)) for literal in expr.atoms(sympy.Float)})
    expr = _replace_constants(expr, constants, sympy)

    # Inspect unevaluated operators before asking SymPy to compute them.
    for node in sympy.postorder_traversal(expr):
        if isinstance(node, sympy.Pow):
            exponent = node.exp
            if _pow_depth(node, sympy) > 3 or any(
                not isinstance(part, (sympy.Number, sympy.NumberSymbol, sympy.Symbol,
                                      sympy.Add, sympy.Mul, sympy.Pow))
                for part in sympy.preorder_traversal(exponent)
            ):
                raise _Unsolvable()
            if exponent.is_number:
                exponent = exponent.doit()
                if exponent.is_real is not True or (abs(exponent) <= 64) is not sympy.S.true:
                    raise _Unsolvable()
                _check_nested_power(node, exponent, sympy)
        elif node.func in (sympy.factorial, sympy.binomial):
            if any(not isinstance(arg, sympy.Integer) or abs(arg) > 100 for arg in node.args):
                raise _Unsolvable()
        elif isinstance(node, sympy.Sum):
            if any(
                len(limit) != 3
                or not all(
                    isinstance(bound, sympy.Symbol)
                    or (isinstance(bound, sympy.Integer) and abs(bound) <= 1000)
                    for bound in limit[1:]
                )
                for limit in node.limits
            ) or any(arg.has(sympy.Sum, sympy.Integral, sympy.Limit) for arg in node.args):
                raise _Unsolvable()
        elif isinstance(node, sympy.Integral):
            if len(node.limits) != 1 or any(arg.has(sympy.Sum, sympy.Integral, sympy.Limit) for arg in node.args):
                raise _Unsolvable()
        elif isinstance(node, sympy.Limit):
            if not isinstance(node.args[1], sympy.Symbol) or any(
                arg.has(sympy.Sum, sympy.Integral, sympy.Limit) for arg in node.args
            ):
                raise _Unsolvable()
        elif isinstance(node, sympy.Derivative) and sum(count for _, count in node.variable_count) > 6:
            raise _Unsolvable()

    return expr


def _parse_matrix(match, sympy, parse_latex):
    prefix, kind, body, bar = match.group("prefix", "kind", "body", "bar")
    if bool(prefix and prefix.startswith("|")) != bool(bar):
        raise SyntaxError(_SYNTAX_ERROR)
    rows = [row.split("&") for row in body.strip().removesuffix(r"\\").split(r"\\")]
    if len(rows) > 6 or len(rows[0]) > 6 or any(len(row) != len(rows[0]) for row in rows):
        raise _Unsolvable()
    matrix = sympy.Matrix([[_parse_scalar(cell.strip(), sympy, parse_latex) for cell in row]
                           for row in rows])
    return matrix, bool(prefix or kind == "vmatrix")


def _numeric_value(expr):
    if expr.is_Integer:
        return str(expr)
    if not (expr.is_number and expr.is_real and expr.is_finite):
        return None
    try:
        approximate = Decimal(str(expr.evalf(40)))
    except InvalidOperation:
        return None
    if approximate.adjusted() > 30:
        return format(approximate, ".6E")
    decimal = format(approximate, ".6f").rstrip("0").rstrip(".")
    return "0" if decimal == "-0" else decimal


def _is_finite_real(expr):
    return expr.is_number and expr.is_real is True and expr.is_finite is True


def _finite_integral_bounds(integral):
    if len(integral.limits[0]) == 3:
        lower, upper = (bound.doit() for bound in integral.limits[0][1:])
        if _is_finite_real(lower) and _is_finite_real(upper):
            return lower, upper
    return None


def _quadrature(integral, bounds, sympy, deadline):
    import mpmath

    variable = integral.variables[0]
    if integral.function.free_symbols - {variable}:
        raise _Unsolvable(_INTEGRAL_ERROR)
    lower, upper = bounds
    if lower == upper:
        return sympy.S.Zero
    oscillatory = integral.function.has(sympy.sin, sympy.cos, sympy.tan, sympy.sec, sympy.csc, sympy.cot)
    if oscillatory and abs(upper - lower) > 500:
        raise TimeoutError()

    start, end = sorted(bounds, key=lambda bound: bound.evalf())
    domain = sympy.Interval(start, end)
    singularities = sympy.singularities(integral.function, variable, domain=domain)
    if singularities is not sympy.S.EmptySet and not isinstance(singularities, sympy.FiniteSet):
        raise _Unsolvable(_INTEGRAL_ERROR)
    interior = sorted((point for point in singularities if point not in bounds),
                      key=lambda point: point.evalf())
    if len(interior) > 16:
        raise _Unsolvable(_INTEGRAL_ERROR)
    points = [start, *interior, end]
    function = sympy.lambdify(variable, integral.function, "mpmath", dummify=True, docstring_limit=0)
    evaluations = 0

    def checked_function(point):
        nonlocal evaluations
        evaluations += 1
        if evaluations > _MAX_QUADRATURE_EVALUATIONS or monotonic() >= deadline:
            raise TimeoutError()
        value = function(point)
        if not mpmath.isfinite(value) or abs(mpmath.im(value)) >= mpmath.mpf("1e-9"):
            raise _Unsolvable(_INTEGRAL_ERROR)
        return mpmath.re(value)

    def integrate_segments(precision):
        with mpmath.workdps(precision):
            endpoints = [mpmath.mpf(str(point.evalf(precision))) for point in points]
            values = []
            for left, right in zip(endpoints, endpoints[1:]):
                value, error = mpmath.quad(checked_function, [left, right], error=True)
                if not mpmath.isfinite(value) or not mpmath.isfinite(error):
                    raise _Unsolvable(_INTEGRAL_ERROR)
                if error > mpmath.mpf("1e-17") * max(mpmath.mpf(1), abs(value)):
                    raise _Unsolvable(_INTEGRAL_ERROR)
                values.append(value)
            return values

    first = integrate_segments(28)
    second = integrate_segments(40)
    with mpmath.workdps(40):
        for low, high in zip(first, second):
            if abs(low - high) > mpmath.mpf("1e-16") * max(mpmath.mpf(1), abs(high)):
                raise _Unsolvable(_INTEGRAL_ERROR)
        value = mpmath.fsum(second)
        if lower != start:
            value = -value
        return sympy.Float(str(value), 15)


def _integral_value(integral, sympy, special, deadline):
    bounds = _finite_integral_bounds(integral)

    def integrate():
        simplified = _compact_trig(integral.function, sympy)
        return sympy.Integral(simplified, *integral.limits).doit()

    try:
        value = (integrate() if bounds is None else _run_before(
            min(monotonic() + _SYMBOLIC_INTEGRAL_SECONDS, deadline - 0.45), integrate,
        ))
    except (_BudgetExpired, TimeoutError):
        if bounds is None:
            raise
        value = None
    except Exception:
        if bounds is None:
            raise
        value = None
    if value is not None and value.has(sympy.nan, sympy.zoo, sympy.oo, -sympy.oo):
        raise _Unsolvable(_INTEGRAL_ERROR if len(integral.limits[0]) != 1 else _INDEFINITE_ERROR)
    if value is not None and not (bounds is not None and value.has(*special)):
        return value, False
    try:
        return _quadrature(integral, bounds, sympy, deadline), True
    except (_BudgetExpired, TimeoutError, _Unsolvable):
        raise
    except Exception as exc:
        raise _Unsolvable(_INTEGRAL_ERROR) from exc


def _format_evaluation(expr, sympy, *, approximate, indefinite):
    if approximate and isinstance(expr, sympy.Expr):
        numeric = _numeric_value(expr)
        if numeric is None:
            raise _Unsolvable(_INTEGRAL_ERROR)
        return {"exact": numeric, "numeric": numeric, "latex": rf"\approx {numeric}", "approximate": True}
    exact = str(expr)
    if len(exact) > 4096:
        raise _Unsolvable()
    if indefinite:
        exact = exact.replace("**", "^").replace("log(", "ln(")
        latex = sympy.latex(expr, ln_notation=True)
        return {"exact": f"{exact} + C", "latex": f"{latex} + C"}
    result = {"exact": exact}
    if isinstance(expr, sympy.MatrixBase):
        numeric_rows = [[_numeric_value(cell) for cell in row] for row in expr.tolist()]
        if all(cell is not None for row in numeric_rows for cell in row):
            result["numeric"] = "[" + ", ".join("[" + ", ".join(row) + "]"
                                               for row in numeric_rows) + "]"
    else:
        numeric = _numeric_value(expr)
        if numeric is not None:
            result["numeric"] = numeric
    return result


def _evaluation_failure(status, message):
    return {"exact": None, "numeric": None, "evalStatus": status, "evalError": message}


def _timeout_result(latex):
    is_integral = r"\int" in latex or "∫" in latex
    return _evaluation_failure("timeout", _INTEGRAL_ERROR if is_integral else "公式求值超时，暂无法求值")


def _evaluate_latex_in_worker(latex, deadline):
    try:
        import sympy
        from sympy.parsing.latex import parse_latex

        source = latex_normalizer._expression_side(latex)
        matrix = _MATRIX.fullmatch(source)
        expr, determinant = (_parse_matrix(matrix, sympy, parse_latex) if matrix
                             else (_parse_scalar(source, sympy, parse_latex), False))
        special = tuple(getattr(sympy, name) for name in _SPECIAL_FUNCTIONS)
        integrals = expr.atoms(sympy.Integral)
        indefinite = bool(integrals) and all(len(item.limits[0]) == 1 for item in integrals)
        approximate = False
        replacements = {}
        for integral in sorted(integrals, key=sympy.default_sort_key):
            value, used_quadrature = _integral_value(integral, sympy, special, deadline)
            replacements[integral] = value
            approximate |= used_quadrature
        has_limit = expr.has(sympy.Limit)
        try:
            evaluated = expr.xreplace(replacements).doit()
        except (NotImplementedError, ValueError) as exc:
            if has_limit:
                raise _Unsolvable(_LIMIT_ERROR) from exc
            raise
        if determinant:
            evaluated = evaluated.det()
        if has_limit and evaluated.has(
            sympy.Limit, sympy.AccumBounds, sympy.oo, -sympy.oo, sympy.nan, sympy.zoo,
        ):
            raise _Unsolvable(_LIMIT_ERROR)
        if indefinite and evaluated.has(*special, sympy.nan, sympy.zoo):
            raise _Unsolvable(_INDEFINITE_ERROR)
        if evaluated.has(sympy.Integral, sympy.Derivative, sympy.Sum, sympy.nan, sympy.zoo):
            raise _Unsolvable(_INTEGRAL_ERROR if integrals else _UNSOLVABLE_ERROR)
        if isinstance(evaluated, sympy.MatrixBase):
            evaluated = evaluated.applyfunc(lambda cell: _compact_trig(cell, sympy, final=True))
        else:
            evaluated = _compact_trig(evaluated, sympy, final=True)
        result = _format_evaluation(
            evaluated, sympy, approximate=approximate,
            indefinite=indefinite and isinstance(expr, sympy.Expr),
        )
        if monotonic() >= deadline:
            raise TimeoutError()
        return {**result, "evalStatus": "ok", "evalError": None}
    except SyntaxError:
        return _evaluation_failure("syntax_error", _SYNTAX_ERROR)
    except (_BudgetExpired, TimeoutError):
        return _timeout_result(latex)
    except _Unsolvable as exc:
        return _evaluation_failure("unsolvable", str(exc) or _UNSOLVABLE_ERROR)
    except Exception:
        return _evaluation_failure("unsolvable", _UNSOLVABLE_ERROR)


class _MathWorker:
    def __init__(self):
        # A Windows venv python.exe can launch a second interpreter. Start it
        # directly so killing and reaping this process also stops SymPy.
        interpreter = sys._base_executable if sys.platform == "win32" else sys.executable
        worker_script = Path(__file__).resolve().with_name("ocr_worker.py")
        package_parent = str(worker_script.parent.parent)
        pythonpath_entries = [package_parent, *(path for path in sys.path if path and path != package_parent)]
        env = dict(os.environ, PYTHONPATH=os.pathsep.join(pythonpath_entries))
        self.process = subprocess.Popen(
            [interpreter, "-B", "-S", str(worker_script), "--evaluate-worker"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, encoding="utf-8",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self.responses = Queue()
        self.startup_timer = Timer(_MATH_STARTUP_SECONDS, self.process.kill)
        self.startup_timer.daemon = True
        self.startup_timer.start()
        self.reader = Thread(target=self._read, daemon=True)
        self.reader.start()
        self.ready = False

    def _read(self):
        try:
            for line in self.process.stdout:
                response = json.loads(line)
                if response == "ready":
                    self.startup_timer.cancel()
                self.responses.put(response)
        except (OSError, ValueError):
            if self.process.poll() is None:
                self.process.kill()
        finally:
            self.startup_timer.cancel()
            self.process.wait()
            self.responses.put(None)

    def _receive(self, deadline):
        try:
            response = self.responses.get(timeout=max(0, deadline - monotonic()))
        except Empty as exc:
            raise TimeoutError() from exc
        if response is None:
            raise EOFError()
        return response

    def wait_until_ready(self, deadline):
        if not self.ready:
            self.ready = self._receive(deadline) == "ready"
            if not self.ready:
                raise EOFError()

    def evaluate(self, latex, deadline):
        self.wait_until_ready(deadline)
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError()
        self.process.stdin.write(json.dumps([latex, remaining]) + "\n")
        self.process.stdin.flush()
        return self._receive(deadline)

    def close(self):
        self.startup_timer.cancel()
        self.startup_timer.join()
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait()
        self.reader.join()
        self.process.stdin.close()
        self.process.stdout.close()


_math_lock = Lock()
_math_worker: _MathWorker | None = None


@atexit.register
def _close_math_worker():
    global _math_worker
    if _math_worker is not None:
        _math_worker.close()
        _math_worker = None


def _warm_math_worker():
    global _math_worker
    with _math_lock:
        if _math_worker is not None and _math_worker.ready:
            return
        try:
            if _math_worker is None:
                _math_worker = _MathWorker()
            _math_worker.wait_until_ready(monotonic() + _MATH_STARTUP_SECONDS)
        except (OSError, EOFError, TimeoutError):
            _close_math_worker()


def warm_math_worker():
    """Explicitly prewarm the isolated SymPy evaluation subprocess."""
    _warm_math_worker()


def _serve_math_worker():
    try:
        import sympy
        from sympy.parsing.latex import parse_latex

        # Load ANTLR and SymPy's lazy integration modules before accepting work.
        parse_latex("0", strict=True)
        x = sympy.Symbol("x")
        sympy.Integral(x**2 * sympy.sin(x), (x, 0, 1)).doit()
        _compact_trig(sympy.sin(x)**2 + sympy.cos(x)**2, sympy, final=True)
    except ImportError:
        return
    print(json.dumps("ready"), flush=True)
    for line in sys.stdin:
        latex, budget = json.loads(line)
        deadline = monotonic() + max(0.0, float(budget))
        with redirect_stdout(sys.stderr):
            result = _evaluate_latex_in_worker(latex, deadline)
        print(json.dumps(result), flush=True)


def evaluate_latex_detailed(latex: str) -> dict:
    """Evaluate LaTeX within a wall-clock budget and report the outcome."""
    global _math_worker
    if not isinstance(latex, str) or not latex.strip() or len(latex) > MAX_LATEX_LENGTH:
        return _evaluation_failure("syntax_error", _SYNTAX_ERROR)
    deadline = monotonic() + _EVALUATION_SECONDS
    if not _math_lock.acquire(timeout=_EVALUATION_SECONDS):
        return _timeout_result(latex)
    try:
        if monotonic() >= deadline:
            return _timeout_result(latex)
        if _math_worker is None:
            _math_worker = _MathWorker()
        if not _math_worker.ready:
            _math_worker.wait_until_ready(monotonic() + _MATH_STARTUP_SECONDS)
            deadline = monotonic() + _EVALUATION_SECONDS
        return _math_worker.evaluate(latex, deadline)
    except TimeoutError:
        # Keep a replacement that is still importing. It has no request to cancel.
        if _math_worker is not None and _math_worker.ready:
            _close_math_worker()
        return _timeout_result(latex)
    except (OSError, EOFError):
        _close_math_worker()
        return _evaluation_failure("unsolvable", _UNSOLVABLE_ERROR)
    finally:
        _math_lock.release()


def evaluate_latex(latex: str) -> dict | None:
    """Return the successful result in the legacy shape."""
    result = evaluate_latex_detailed(latex)
    if result.pop("evalStatus") != "ok":
        return None
    result.pop("evalError")
    return result
