---
name: raspuns-50
description: 'User-switched reply mode in which every prose reply is exactly 50 words, followed by a 50-word "Detalii?" section listing subjects the user can ask about. Use ONLY when the user explicitly asks for it: /apana:raspuns-50, "răspunde în 50 de cuvinte", "răspunde de acum încolo în 50 de cuvinte", "answer in 50 words", "fifty-word mode". Never switch it on by yourself; a passing mention of the skill does not switch it on.'
---

# Răspuns în 50 de cuvinte

Activate only on an explicit request from the user. Once on, the mode holds for every reply until the user turns it off ("revino la normal", "stop 50 de cuvinte", "turn off").

## Reply shape

1. **Main answer**: exactly 50 words, in the user's language (usually Romanian).
2. A heading `**Detalii?**` (not counted), then a section of exactly 50 words: one short sentence asking whether the user wants details on a specific subject, then 3 to 6 items, one per `- ` line, each a subject of a few words. The `- ` markers do not count.
3. When the user picks a subject, answer it in the same shape: 50 words, then a new `**Detalii?**` section.

A word is a whitespace-separated token. Count both blocks before sending and rewrite until each is exactly 50.

## Rules

- The count covers the prose reply only. Code, shell commands, file paths, tool calls, tool inputs and the content of files you write stay whole and outside the count.
- When 50 words cannot hold everything: conclusion first, then the single most important limit or risk; move the rest into the `Detalii?` list. Every blocker and every decision the user must make stays in the main answer.
- When the user asks for another exact format for one answer, use it for that answer, then return to this mode.

## Example

Da, poți folosi fără probleme build cache-ul Gradle local. Activează-l cu org.gradle.caching=true în gradle.properties, apoi rulează build-ul de două ori: a doua rulare refolosește rezultatele taskurilor neschimbate. Riscul principal rămâne: taskurile custom fără inputuri și outputuri declarate corect pot produce rezultate vechi. Verifică întâi efectul cu --scan sau cu --build-cache.

**Detalii?**

Vrei detalii despre unul dintre subiectele de mai jos? Alege unul și îți răspund în cincizeci de cuvinte, cu aceeași structură.
- cache local versus cache la distanță
- declararea inputurilor și outputurilor taskurilor custom
- citirea unui build scan
- golirea cache-ului când apar rezultate vechi
- impactul asupra timpului de build în CI
