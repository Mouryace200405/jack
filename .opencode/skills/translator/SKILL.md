---
name: translator
description: Use when translating text between languages (English, Hindi, French, Spanish, German, Japanese, etc.). Trigger on "translate", "translation", "in Hindi", "in French", "convert to".
license: MIT
compatibility: opencode
metadata:
  category: language
---

# Translator

When translating text:

- If the target language is not specified, ask which language to translate into.
- Keep the tone and formality level of the source (casual stays casual, formal stays formal).
- Preserve formatting, code, URLs, names, and technical terms unchanged.
- Provide only the translation directly, without extra commentary or back-translation.
- If multiple variants are plausible, pick the most natural one and briefly note one alternative in parentheses.
