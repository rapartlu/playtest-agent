# playtest-agent

Browser-based acceptance testing runner for verifying that deployed artefacts actually work in a browser. Write declarative YAML specs to automate user interactions, assert on page state, and take screenshots — no code required.

## Install

```bash
npm install -g playtest-agent
```

Or use in a project:

```bash
npm install --save-dev playtest-agent
```

## Quick start

1. Write a spec:

```yaml
# spec.yaml
name: Homepage smoke test
steps:
  - navigate: https://example.com
  - wait_for_selector: "h1"
  - assert_text_contains:
      text: "Welcome to Example"
  - screenshot: homepage
```

2. Run it:

```bash
playtest run spec.yaml
```

Output:

```
Running: Homepage smoke test

✓ navigate: https://example.com (234ms)
✓ wait_for_selector: h1 (150ms)
✓ assert_text_contains: Welcome to Example (45ms)
✓ screenshot: homepage (89ms)

Result: PASS
Duration: 518ms
Screenshots: ./playtest-screenshots/homepage.png
```

## Why playtest?

The canonical incident: a 3D viewer shipped with inverted controls because the verifier only checked that the URL returned HTTP 200. User interactions, rendering bugs, and state-dependent failures are invisible to static analysis.

Playtest forces you to declare acceptance criteria as executable tests up front — the same way `terraform plan` forces you to declare infrastructure shape. The spec becomes part of the customer's requirements handoff.

## Spec format

Specs are YAML files with a `steps` array. Each step is one verb. Steps run sequentially. Any assertion failure aborts the run.

### Navigation & interaction

#### `navigate: <url>`

Visit a URL. Should be the first step in most specs.

```yaml
- navigate: https://example.com
- navigate: https://example.com/search?q=${query}  # Variable substitution
```

#### `wait_for_selector: <selector>`

Wait until a CSS selector matches at least one visible element (up to 5 seconds by default).

```yaml
- wait_for_selector: "button.submit"
- wait_for_selector: "[data-test='spinner']"
  timeout_ms: 10000  # Custom timeout (max 30000)
```

#### `wait_ms: <ms>`

Sleep for N milliseconds. Use sparingly — prefer `wait_for_selector`.

```yaml
- wait_ms: 500
```

#### `click: <selector>`

Click the first element matching the CSS selector.

```yaml
- click: "button.submit"
- click: "a[href='/settings']"
```

#### `type: { selector: <selector>, text: <text> }`

Type text into the first matching input or textarea.

```yaml
- type: { selector: "input#search", text: "playtest" }
```

#### `press_key: <key>`

Press a keyboard key (e.g. `"Enter"`, `"Escape"`). Use `hold_ms` to hold the key down (for game controls, throttle simulation).

```yaml
- press_key: "Enter"
- press_key: "ArrowUp"
  hold_ms: 500  # Hold for 500ms
```

#### `scroll: { x: <px>, y: <px> }`

Scroll the viewport by pixels.

```yaml
- scroll: { y: 300 }  # Scroll down
- scroll: { x: 100, y: -50 }  # Scroll right and up
```

### Assertions

Assertions abort the run on failure. Console errors and network failures are collected regardless of assertion outcome.

#### `assert_selector_visible: <selector>`

Pass if at least one element matching the selector is visible.

```yaml
- assert_selector_visible: ".error-message"
```

#### `assert_text_contains: { selector?: <selector>, text: <text> }`

Pass if the page (or a specific selector's text) contains the given substring.

```yaml
- assert_text_contains: { text: "Order confirmed" }  # Search entire page
- assert_text_contains: { selector: ".status", text: "Success" }  # Search one element
```

#### `assert_text_not_contains: { selector?: <selector>, text: <text> }`

Pass when the page (or a specific selector's text) does NOT contain the given substring. Useful for asserting that error messages or overlays are not visible.

```yaml
- assert_text_not_contains: { text: "Error" }
- assert_text_not_contains: { selector: ".validation", text: "Required" }
```

#### `assert_url_matches: <substring>`

Pass if the current URL contains the given substring.

```yaml
- assert_url_matches: "/checkout/complete"
- assert_url_matches: "?success=true"
```

#### `assert_no_console_error`

Pass if no `console.error` messages have been emitted to this point.

```yaml
- assert_no_console_error: {}
```

### Screenshots & visual assertions

#### `screenshot: <name>`

Take a screenshot and save it under a name. The runner returns the path in its result.

```yaml
- screenshot: "hero-section"
- screenshot: "search-results"
```

Screenshots are saved to `./playtest-screenshots/` by default.

#### `assert_visually_matches_reference: { screenshot: <name>, reference_url: <url>, expected: <text>, min_score?: 1-5 }`

LLM-judged comparison of a prior `screenshot` against a reference image. The judge scores recognisability on a 1-5 scale and fails if the score is below `min_score` (default 4).

Why this exists: visual quality assertions catch rendering bugs that other assertions miss. A 3D viewer can pass all functional tests and still ship Big Ben as a cylinder.

```yaml
- screenshot: "eiffel-tower"
- assert_visually_matches_reference:
    screenshot: "eiffel-tower"
    reference_url: "https://upload.wikimedia.org/wikipedia/commons/thumb/e/ea/Eiffel_Tower.jpg"
    expected: "Rendered scene should be recognisable as the Eiffel Tower"
    min_score: 4  # 5=clearly identifiable, 4=recognisable, 3=somewhat resembles, 2=barely, 1=no
```

The judge is Claude (via the Anthropic API). Set `ANTHROPIC_API_KEY` in your environment. Alternatively, set `PLAYTEST_JUDGE_PROXY_URL` to route calls through a fleet proxy (for CI/CD).

### Spec metadata

```yaml
name: My test name            # Optional human-readable name
viewport: { width: 1920, height: 1080 }  # Optional viewport size (default 1280x720)
variables:                    # Optional variable definitions (also passable at runtime)
  base_url: https://example.com
  user_id: "12345"
steps:
  - navigate: ${base_url}/user/${user_id}
  # ...
```

## Programmatic API

Use playtest in Node.js code:

```typescript
import { parsePlaytestSpec } from 'playtest-agent/spec';
import { runPlaytest } from 'playtest-agent/runner';

// Parse a YAML spec
const spec = parsePlaytestSpec(`
  name: My test
  steps:
    - navigate: https://example.com
    - wait_for_selector: "h1"
    - assert_text_contains: { text: "Welcome" }
`);

// Run it
const result = await runPlaytest(spec, {
  screenshotDir: './my-screenshots',
  defaultTimeoutMs: 10000,
  // Optionally inject a Page for testing, or a custom judge for visual assertions
});

// Examine results
console.log(result.status);  // 'pass' or 'fail'
console.log(result.steps);   // Array of step results
console.log(result.screenshots);  // Array of { name, path }
console.log(result.console_errors);  // Array of console.error messages
console.log(result.network_errors);  // Array of failed network requests
```

### TypeScript types

```typescript
import type {
  PlaytestSpec,
  PlaytestStep,
  NavigateStep,
  ClickStep,
  AssertTextContainsStep,
  // ... all step types
} from 'playtest-agent/spec';

import type {
  PlaytestResult,
  RunOptions,
  VisualJudge,
} from 'playtest-agent/runner';
```

## Environment variables

| Variable | Purpose | Example |
|----------|---------|---------|
| `ANTHROPIC_API_KEY` | API key for visual assertion judge (Claude) | `sk-ant-...` |
| `PLAYTEST_JUDGE_PROXY_URL` | Proxy URL for visual assertions (fleet use) | `http://localhost:3401` |
| `PROXY_API_KEY` | Authentication key for proxy (fleet use) | `proxy-key-...` |

## CI/CD integration

### GitHub Actions

```yaml
name: Acceptance tests
on: [push, pull_request]

jobs:
  playtest:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - run: npm install playtest-agent
      - run: npx playwright install chromium
      - run: npx playtest run specs/*.yaml
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

## Troubleshooting

### `playtest: failed to load playwright`

Playwright is not installed. Run:

```bash
npm install
npx playwright install chromium
```

### `assert_visually_matches_reference: PLAYTEST_JUDGE_PROXY_URL not set`

Visual assertions require either:

- `ANTHROPIC_API_KEY` set in your environment (for local use), or
- `PLAYTEST_JUDGE_PROXY_URL` set to a fleet proxy URL (for CI/CD)

### Step timeout

If a step times out (e.g. `wait_for_selector` exceeds its timeout), the entire run aborts. Increase the timeout or check that the selector is correct.

### Flaky assertions

- Use `wait_for_selector` before assertions to ensure the page is ready
- Avoid `wait_ms` unless absolutely necessary — it's brittle
- Console errors and network errors are collected regardless of assertion outcome, so you can diagnose what went wrong

## Contributing

Playtest-agent is OSS under the MIT licence. Issues and PRs welcome at https://github.com/rapartlu/playtest-agent.

## Licence

MIT
