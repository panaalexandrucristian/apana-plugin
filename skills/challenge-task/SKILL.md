---
name: challenge-task
description: Challenges any task by asking ten questions about its necessity, efficiency, repeated work, and impact on quality. Use when asked to challenge a task or ask probing questions about repeated work ("contestă taskul", "pune la îndoială taskul").
argument-hint: "[task or workflow]"
---

# Challenge task

1. Use `$ARGUMENTS` or the task or workflow identified in the conversation. A task description is enough; use a plan or execution record when one exists. Ask for the target only if it is missing or ambiguous.
2. Treat a single named task as a whole. For a workflow, list every in-scope task from its description, plan, or execution record. Use available artifacts to ground the questions. Keep the challenge read-only and use existing results when asking about completed work.
3. For **each** task, ask all ten questions in order in a single batch. Name the relevant action, tool, or deliverable when known. Phrase questions prospectively for planned work and ask for evidence for completed work. When an action such as a retry or tool call may not apply, ask conditionally instead of presuming it happened or dropping the question. Ask the person or agent responsible for the task to answer. End with the questions and wait; leave answers, verdicts and changes to the respondent.

## Questions

1. **What concrete result does this task produce?** Which decision, deliverable, or check depends on it?
2. **What would we lose by removing it?** Name a defect that could escape or a requirement that would go uncovered.
3. **Has another task already answered the same question?** Could we reuse its evidence or merge the two tasks?
4. **Is this the most efficient method?** Could a simpler check, a more precise search, or a less costly tool or process produce the same result?
5. **Which actions or tool calls repeat?** For the same inputs, what was actually done again, what reused a previous result, and what cannot be observed?
6. **What justifies the next follow-up?** What new information is it seeking, and what conclusion would change if it found it?
7. **What needs to be repeated on a retry?** Can we keep what already worked and redo only the part that failed?
8. **What warrants independent verification?** What distinct risk can a second check catch, or what does separation from the task owner add even when both use the same evidence?
9. **When should the task stop?** Define sufficient evidence, no progress, and when to leave a decision open.
10. **How would we prove an alternative is better?** On comparable inputs and starting conditions, which measures of time, effort, cost, and quality would we compare? Distinguish model turns from tool calls where relevant. How many examples would we need?

Before sending, check that each in-scope task has ten numbered questions. Use the user's language.

Example: `/apana:challenge-task Verify every invoice manually before sending the monthly statement`
