"""Unit tests for HTTP Accept-Encoding quality-factor parsing."""

import math

from server.app.http_encoding import is_encoding_accepted, parse_accept_encoding


def test_parse_accept_encoding_basic_and_whitespace():
    qualities = parse_accept_encoding("  GZIP ,  br ; q = 0.8 , zstd ; Q=0.5 ")
    assert qualities == {"gzip": 1.0, "br": 0.8, "zstd": 0.5}
    assert is_encoding_accepted(qualities, "gzip") is True
    assert is_encoding_accepted(qualities, "GZIP") is True
    assert is_encoding_accepted(qualities, "br") is True
    assert is_encoding_accepted(qualities, "zstd") is True
    assert is_encoding_accepted(qualities, "deflate") is False


def test_parse_accept_encoding_empty_header():
    qualities = parse_accept_encoding("")
    assert is_encoding_accepted(qualities, "gzip") is False
    assert is_encoding_accepted(qualities, "zstd") is False


def test_parse_accept_encoding_duplicate_entries_last_wins():
    qualities = parse_accept_encoding("gzip;q=1, gzip;q=0")
    assert qualities["gzip"] == 0.0
    assert is_encoding_accepted(qualities, "gzip") is False

    qualities = parse_accept_encoding("gzip;q=0, gzip;q=0.5")
    assert qualities["gzip"] == 0.5
    assert is_encoding_accepted(qualities, "gzip") is True


def test_parse_accept_encoding_invalid_q_values():
    qualities = parse_accept_encoding("gzip;q=abc, zstd;q=, br;foo=bar;q=0.7")
    assert qualities == {"gzip": 0.0, "zstd": 0.0, "br": 0.7}
    assert is_encoding_accepted(qualities, "gzip") is False
    assert is_encoding_accepted(qualities, "zstd") is False
    assert is_encoding_accepted(qualities, "br") is True


def test_parse_accept_encoding_out_of_range_weights():
    qualities = parse_accept_encoding("gzip;q=1.5, zstd;q=-0.1, br;q=0, deflate;q=nan, identity;q=inf")
    assert qualities["gzip"] == 1.5
    assert qualities["zstd"] == -0.1
    assert qualities["br"] == 0.0
    assert math.isnan(qualities["deflate"])
    assert math.isinf(qualities["identity"])
    assert is_encoding_accepted(qualities, "gzip") is False
    assert is_encoding_accepted(qualities, "zstd") is False
    assert is_encoding_accepted(qualities, "br") is False
    assert is_encoding_accepted(qualities, "deflate") is False
    assert is_encoding_accepted(qualities, "identity") is False


def test_is_encoding_accepted_wildcard_fallback_and_explicit_rejection():
    qualities = parse_accept_encoding("gzip;q=0, *;q=1")
    assert is_encoding_accepted(qualities, "gzip") is False
    assert is_encoding_accepted(qualities, "zstd") is True

    wildcard_zero = parse_accept_encoding("*;q=0")
    assert is_encoding_accepted(wildcard_zero, "gzip") is False

    wildcard_default = parse_accept_encoding("*")
    assert is_encoding_accepted(wildcard_default, "gzip") is True
    assert is_encoding_accepted(wildcard_default, "zstd") is True
