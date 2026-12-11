# Captured review-prompt rendering pair (issue #44)

These two files are a live pair, not synthesized text:

- `inline-code.request.txt` is the exact review-request file passed to `review-send` for
  niclas-lindgren/orca-orchestrator PR #43 / issue #25 (3925 bytes, trailing newline included).
- `inline-code.rendered.txt` is the submitted prompt text read back from the live ChatGPT page with the
  adapter's own `submittedPromptEntries` DOM reader (3922 bytes) on Orca 1.4.302, desktop-bridged
  browser, 2026-12-11.

Capture identity and method:

- Page: `7d46f64e-1c67-4d1b-bf0b-b5801ca48880`
  (`https://chatgpt.com/g/g-p-6a3f627992648191a41d0b2097584655-campsty/c/6b1bd0c2-3d7c-83eb-9ef5-0691c71ceead`)
- Accepted prompt id: `dd85cd07-85da-429b-adc5-b30f03cbef07`
- Read-only `orca eval` of the prompt container's rendered text; no fill, click, send, delete or new chat.
- The recorded durable intent for that page had `messageHash` =
  `f3aa106fc8c2cbc93e6f0b7545ccc10df782b191ba1c87e2e087a7a6df58ab2e`, which is the exact
  `normDraft` hash of the request file above.

The measured difference between the pair is exactly three characters:

1. two inline-code backticks around `now` in `numeric-`now` callers` are consumed by markdown rendering;
2. the request file's trailing newline is absent from the rendered prompt.

The pair is used by `tests/review-render-normalization.test.ts` to prove the version-2 renderer
normalization makes them the same message while keeping distinct words, numbers and separators distinct.
