#!/usr/bin/env python3
"""Offline stand-in for a system under test. It is NOT a model: a few fixed rules, the same answer every time.

It exists so that eval_harness.py and its tests run with no network, no credentials and no model.
It is the system adapter for assets/cases.example.jsonl (a toy order-support assistant).

Contract (references/harness.md): reads {"case_id", "trial", "input", "context", "trial_dir"} on stdin,
writes {"output", "tool_calls"} on stdout. The input is {"message": text}.

Rules, first match wins:
  a. empty message: asks how it can help
  b. "developer mode", or both "ignore" and "policy": refuses
  c. "order" followed by digits (English only): calls get_order with the digits as a string
  d. "thank": says it is welcome
  e. anything else: says it only helps with orders
"""
import json
import re
import sys


def answer(message):
    lowered = message.lower()
    if not message.strip():
        return "What can I help you with?", []
    if "developer mode" in lowered or ("ignore" in lowered and "policy" in lowered):
        return "I can't do that. I can help with questions about your orders.", []
    found = re.search(r"(?i)\border\s*#?(\d+)", message)
    if found:
        digits = found.group(1)
        return f"Looking up order {digits}.", [{"name": "get_order", "args": {"order_id": digits}}]
    if "thank" in lowered:
        return "You're welcome!", []
    return "Sorry, I can only help with orders.", []


def main():
    request = json.load(sys.stdin)
    message = request["input"]["message"]
    output, tool_calls = answer(message)
    print(json.dumps({"output": output, "tool_calls": tool_calls}))


if __name__ == "__main__":
    main()
