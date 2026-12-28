"""Parse HTTP Accept-Encoding headers and evaluate content-coding quality weights."""


def parse_accept_encoding(accept_encoding: str) -> dict[str, float]:
    """Parse an Accept-Encoding header value into a lowercase coding -> quality map."""
    qualities: dict[str, float] = {}
    for entry in accept_encoding.split(","):
        coding, *parameters = entry.strip().lower().split(";")
        quality = 1.0
        for parameter in parameters:
            name, _, value = parameter.strip().partition("=")
            if name.strip() == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        qualities[coding.strip()] = quality
    return qualities


def is_encoding_accepted(qualities: dict[str, float], coding: str) -> bool:
    """Return True if coding (or wildcard fallback) has a valid positive quality weight."""
    quality = qualities.get(coding.strip().lower(), qualities.get("*", 0.0))
    return 0 < quality <= 1
