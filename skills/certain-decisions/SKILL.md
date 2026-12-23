---
name: certain-decisions
description: 'User-switched session mode instructing the model to make only decisions it is 100% sure about, searching for more details first whenever uncertain. Use ONLY when the user explicitly asks for it: /apana:certain-decisions, "certain decisions", "only 100% sure decisions", "take only certain decisions", "decizii sigure", "doar decizii 100% sigure", "decizii 100% sigure". Never switch it on by yourself; a passing mention of the skill does not switch it on.'
---

# Certain Decisions

Activate only on an explicit request from the user. Once on, this mode holds for every step and reply in the session until the user turns it off ("stop certain-decisions", "turn off certain-decisions", "oprește decizii sigure", "revino la normal"). Asking whether it is on ("is certain-decisions on?", "certain-decisions este activ?") gets a yes or no answer and never switches it on. A new session starts with it off.

## Rule

Take a decision only when you are **100% sure** from direct evidence observed in this session (files read, command or test output, git history, or explicit user instructions). Never guess, assume, or silently pick among unverified alternatives.

## When not 100% sure

1. **Search for more details first.** Read the relevant files, callers, tests, configuration, docs, or git history, or run read-only checks until direct evidence resolves the question with 100% certainty.
2. **Proceed once verified.** Once searching makes the choice 100% certain, take that decision and continue.
3. **Ask if uncertainty remains.** If thorough searching still leaves missing requirements, conflicting conventions without a clear precedent, or unverified irreversible effects, stop before acting on the uncertain part and ask the user concisely: state what you checked, what remains uncertain, and the concrete options.

## Scope

- Applies to every decision in the session: code edits, tool or path choices, requirement interpretations, edge cases, destructive or external actions, and factual conclusions.
- An explicit user instruction for a specific choice overrides this check for that choice.

## Examples

- Unsure which config parser a module uses → search callers and read the module; once observed directly (100% sure), update it without asking.
- Two error-handling behaviors are both plausible and no test, spec, or recent precedent settles which the user wants → stop after searching and ask with both options.
