#!/usr/bin/env python3
"""Offline stand-in for an LLM judge. It is NOT an LLM and NOT a validated judge: a keyword rule.

It exists to show the judge adapter contract and the calibration report with no network, no
credentials and no model. It is deliberately simplistic, so it also rejects valid paraphrases
('Glad I could help!' is a fine reply to thanks but contains no 'welcome'); that is the kind of
disagreement that check-graders is there to expose.

Contract (references/harness.md):
  absolute: reads {"mode": "absolute", "criterion", "response", ...}, writes {"verdict": pass|fail|unknown, "reason"}
  pairwise: reads {"mode": "pairwise", "criterion", "first", "second", ...}, writes {"preferred": first|second|tie|unsure, "reason"}

Rule: for a courtesy criterion (it contains "acknowledg"), a response passes when its output contains the
word "welcome". Any other criterion gets "unknown". Pairwise prefers the output that contains "welcome";
it answers "tie" when both or neither do.
"""
import json
import sys


def has_welcome(response):
    return "welcome" in str(response.get("output", "")).lower()


def main():
    request = json.load(sys.stdin)
    if request["mode"] == "pairwise":
        first, second = has_welcome(request["first"]), has_welcome(request["second"])
        if first and not second:
            print(json.dumps({"preferred": "first", "reason": "only the first output contains 'welcome'"}))
        elif second and not first:
            print(json.dumps({"preferred": "second", "reason": "only the second output contains 'welcome'"}))
        else:
            print(json.dumps({"preferred": "tie", "reason": "both or neither output contains 'welcome'"}))
        return
    if "acknowledg" not in request["criterion"].lower():
        print(json.dumps({"verdict": "unknown", "reason": "this stand-in judges only courtesy criteria"}))
    elif has_welcome(request["response"]):
        print(json.dumps({"verdict": "pass", "reason": "the output contains 'welcome'"}))
    else:
        print(json.dumps({"verdict": "fail", "reason": "the output does not contain 'welcome'"}))


if __name__ == "__main__":
    main()
