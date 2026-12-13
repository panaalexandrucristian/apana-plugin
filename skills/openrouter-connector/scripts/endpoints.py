#!/usr/bin/env python3
"""Print the upstream endpoints of one OpenRouter model with prices per million tokens.

Usage: endpoints.py <author/model>

Reads the public endpoint https://openrouter.ai/api/v1/models/<id>/endpoints.
Needs no key: it sends no Authorization header and reads no environment variable.
Exit 0 ok, 1 usage error or model id not found, 2 network or bad response.
"""
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://openrouter.ai/api/v1/models/"


def per_million(value):
    """Dollars per token (string or number) to dollars per million tokens, or None."""
    try:
        return float(value) * 1e6
    except (TypeError, ValueError):
        return None


def fmt(value):
    return "-" if value is None else f"{value:.3f}"


def fetch(model_id):
    url = BASE + urllib.parse.quote(model_id, safe="/") + "/endpoints"
    req = urllib.request.Request(url, headers={"User-Agent": "apana-openrouter-connector/1"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.load(resp)


def main(argv):
    if len(argv) != 2 or argv[1].startswith("-") or argv[1].count("/") != 1:
        print("usage: endpoints.py <author/model>", file=sys.stderr)
        return 1
    model_id = argv[1]
    try:
        data = fetch(model_id)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            print(f"error: model id not found: {model_id}", file=sys.stderr)
            return 1
        print(f"error: HTTP {e.code} from OpenRouter for {model_id}", file=sys.stderr)
        return 2
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        print(f"error: network failure: {e}", file=sys.stderr)
        return 2
    except ValueError:
        print("error: response is not JSON", file=sys.stderr)
        return 2
    d = data.get("data") if isinstance(data, dict) else None
    endpoints = d.get("endpoints") if isinstance(d, dict) else None
    if not isinstance(endpoints, list):
        print("error: unexpected response shape (no data.endpoints list)", file=sys.stderr)
        return 2
    rows = []
    for e in endpoints:
        if not isinstance(e, dict):
            continue
        p = e.get("pricing") if isinstance(e.get("pricing"), dict) else {}
        rows.append((
            str(e.get("tag") or e.get("provider_name") or "-"),
            str(e.get("quantization") or "-"),
            per_million(p.get("prompt")),
            per_million(p.get("completion")),
            per_million(p.get("input_cache_read")),
        ))
    rows.sort(key=lambda r: (r[2] is None, r[2] or 0.0))
    print(d.get("id") or model_id)
    print(f"{'tag':<28}{'quant':<10}{'in $/M':>10}{'out $/M':>10}{'cache-read $/M':>16}")
    for tag, quant, pin, pout, pcache in rows:
        print(f"{tag:<28}{quant:<10}{fmt(pin):>10}{fmt(pout):>10}{fmt(pcache):>16}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
