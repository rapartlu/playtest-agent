/**
 * Playtest spec — declarative assertion language for verifying that a
 * deployed customer artefact actually works in a browser, not just that
 * its URL returns 200.
 *
 * Why this exists: see issue #2760. Verifier-agent was a code-reading
 * agent — it checked URLs returned 200 and acceptance-criteria text
 * matched the manifest. The Rd5xhL2j v4 driving game shipped with
 * inverted steering + flying car because nobody actually tried it.
 * Operator became the QA layer.
 *
 * This spec defines a small, constrained verb set that forces the
 * define-agent (and customer-job authors) to write better acceptance
 * criteria up front — the same way `terraform plan` forces you to
 * declare infrastructure shape declaratively.
 *
 * Spec is YAML. Each step is one verb. Verbs run sequentially. Any
 * assertion failure aborts the run. Console errors + failed network
 * responses get collected regardless of assertion outcome.
 */

import { parse as parseYaml } from "yaml";

// ─── Verb shapes ─────────────────────────────────────────────────────────────

/** Visit a URL. Should be the first step in most specs. */
export interface NavigateStep {
  navigate: string;
}

/** Wait until a CSS selector matches at least one visible element. */
export interface WaitForSelectorStep {
  wait_for_selector: string;
  /** Default 5000ms. Max 30000ms. */
  timeout_ms?: number;
}

/** Sleep for N ms. Use sparingly — prefer wait_for_selector. */
export interface WaitMsStep {
  wait_ms: number;
}

/** Click the first element matching the CSS selector. */
export interface ClickStep {
  click: string;
}

/** Type text into the first matching input/textarea. */
export interface TypeStep {
  type: { selector: string; text: string };
}

/**
 * Press a keyboard key. When `hold_ms` is set, the key is held down for
 * that long before being released — important for game controls
 * (steering, throttle) where a single keypress is too brief to
 * exercise the actual behaviour.
 */
export interface PressKeyStep {
  press_key: string;
  hold_ms?: number;
}

/** Scroll the viewport by px. */
export interface ScrollStep {
  scroll: { x?: number; y?: number };
}

/** Pass if at least one element matching the selector is visible. */
export interface AssertSelectorVisibleStep {
  assert_selector_visible: string;
}

/**
 * Pass if the page (or a specific selector's text) contains the given
 * substring. When `selector` is set, asserts against that element's
 * textContent; otherwise asserts against the full <body>.
 */
export interface AssertTextContainsStep {
  assert_text_contains: { selector?: string; text: string };
}

/**
 * Pass when the page (or a specific selector's text) does NOT contain
 * the given substring. Pair to `assert_text_contains` — useful for
 * asserting that an error overlay isn't visible, e.g.:
 *
 *   assert_text_not_contains: { text: "viewer failed to start" }
 *
 * Discovered 2026-06-07 against the sjfcqoyt 3D viewer: the page
 * renders defensive failure text ("3D viewer failed to start —
 * reload the page") as actual DOM content when its Three.js init
 * crashes. The console.error fires in some browser configs and not
 * others, so `assert_no_console_error` alone is not a reliable gate
 * — but the page-level failure text is consistent regardless of
 * which throw path fires.
 */
export interface AssertTextNotContainsStep {
  assert_text_not_contains: { selector?: string; text: string };
}

/** Pass if document.location matches the given substring or regex. */
export interface AssertUrlMatchesStep {
  assert_url_matches: string;
}

/** Pass if no console.error messages have been emitted to this point. */
export interface AssertNoConsoleErrorStep {
  assert_no_console_error: Record<string, never>;
}

/**
 * Take a screenshot, save it under a name. The runner returns the path
 * in its result so the verifier-agent (or a human reviewer) can attach
 * it to the verification report.
 */
export interface ScreenshotStep {
  screenshot: string;
}

/**
 * Visual-quality assertion: LLM-judged comparison of a prior `screenshot`
 * step's image against a reference image fetched from a URL. Issue #2943.
 *
 * Why this exists: playtest was a crash-detector but not a quality-detector.
 * sJFCqoyt v8 shipped Big Ben as cylinder-with-box-on-side, passed every
 * assertion ("canvas renders, no console errors, search flow works"), and
 * the customer opened the page to find boxes pretending to be a clock tower.
 * The screenshot is taken (we have that step) — but nothing was *judging*
 * whether the screenshot showed the thing the customer asked for.
 *
 * The runner sends the screenshot + the reference image + the `expected`
 * description to Claude, gets back a 1-5 recognisability score, and fails
 * the step if the score is below `min_score`.
 *
 * Example:
 *
 *   - screenshot: eiffel-realistic
 *   - assert_visually_matches_reference:
 *       screenshot: eiffel-realistic
 *       reference_url: https://upload.wikimedia.org/.../Tour_Eiffel_Wikimedia_Commons.jpg
 *       expected: "rendered scene should be recognisable as the Eiffel Tower"
 *       min_score: 4
 */
export interface AssertVisuallyMatchesReferenceStep {
  assert_visually_matches_reference: {
    /** Name of a prior screenshot step. Required. */
    screenshot: string;
    /** Reference image URL (publicly fetchable). Required. */
    reference_url: string;
    /** Human-readable description of what the screenshot should depict. Required. */
    expected: string;
    /**
     * Minimum 1-5 score to pass. Default 4. 5 = "clearly identifiable",
     * 4 = "recognisable", 3 = "somewhat resembles", 2 = "barely", 1 = "no".
     */
    min_score?: number;
  };
}

export type PlaytestStep =
  | NavigateStep
  | WaitForSelectorStep
  | WaitMsStep
  | ClickStep
  | TypeStep
  | PressKeyStep
  | ScrollStep
  | AssertSelectorVisibleStep
  | AssertTextContainsStep
  | AssertTextNotContainsStep
  | AssertUrlMatchesStep
  | AssertNoConsoleErrorStep
  | ScreenshotStep
  | AssertVisuallyMatchesReferenceStep;

export interface PlaytestSpec {
  /** Steps to execute in order. */
  steps: PlaytestStep[];
  /** Optional human-readable spec name. */
  name?: string;
  /** Optional URL variable references inside `navigate` (`${deployed_url}`). */
  variables?: Record<string, string>;
  /**
   * Optional viewport size override. Default 1280×720 (close to most
   * desktop browser layouts but small enough to fit on a server).
   */
  viewport?: { width: number; height: number };
}

// ─── Parser ──────────────────────────────────────────────────────────────────

const VERB_KEYS: ReadonlySet<string> = new Set([
  "navigate",
  "wait_for_selector",
  "wait_ms",
  "click",
  "type",
  "press_key",
  "scroll",
  "assert_selector_visible",
  "assert_text_contains",
  "assert_text_not_contains",
  "assert_url_matches",
  "assert_no_console_error",
  "screenshot",
  "assert_visually_matches_reference",
]);

/**
 * Parse a YAML/JSON playtest spec into a validated PlaytestSpec.
 * Throws on missing fields, unknown verbs, or wrong-type arguments.
 * The thrown error always names the offending step index so the
 * operator can fix the spec quickly.
 */
export function parsePlaytestSpec(source: string, variables?: Record<string, string>): PlaytestSpec {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (err) {
    throw new Error(`playtest spec: YAML parse failed: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`playtest spec: top-level must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.steps)) {
    throw new Error(`playtest spec: missing or non-array \`steps\``);
  }
  const mergedVars = { ...(obj.variables as Record<string, string> | undefined), ...variables };
  const steps: PlaytestStep[] = [];
  for (let i = 0; i < obj.steps.length; i++) {
    steps.push(validateStep(obj.steps[i], i, mergedVars));
  }
  const viewport = obj.viewport as { width: unknown; height: unknown } | undefined;
  return {
    steps,
    name: typeof obj.name === "string" ? obj.name : undefined,
    variables: mergedVars,
    viewport:
      viewport && typeof viewport.width === "number" && typeof viewport.height === "number"
        ? { width: viewport.width, height: viewport.height }
        : undefined,
  };
}

function validateStep(raw: unknown, index: number, vars: Record<string, string>): PlaytestStep {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`playtest spec step ${index}: must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const verb = Object.keys(obj).find((k) => VERB_KEYS.has(k));
  if (!verb) {
    throw new Error(
      `playtest spec step ${index}: no known verb in keys [${Object.keys(obj).join(", ")}]. Known verbs: ${[...VERB_KEYS].join(", ")}`,
    );
  }
  const arg = obj[verb];
  switch (verb) {
    case "navigate":
    case "wait_for_selector":
    case "click":
    case "assert_selector_visible":
    case "assert_url_matches":
    case "screenshot":
      if (typeof arg !== "string" || arg.length === 0) {
        throw new Error(`playtest spec step ${index}: \`${verb}\` requires a non-empty string`);
      }
      // Variable interpolation
      return { [verb]: substitute(arg, vars), ...(verb === "wait_for_selector" && typeof obj.timeout_ms === "number" ? { timeout_ms: obj.timeout_ms } : {}) } as PlaytestStep;
    case "wait_ms":
      if (typeof arg !== "number" || arg < 0) {
        throw new Error(`playtest spec step ${index}: \`wait_ms\` requires a non-negative number`);
      }
      return { wait_ms: arg };
    case "type":
      if (!arg || typeof arg !== "object") {
        throw new Error(`playtest spec step ${index}: \`type\` requires { selector, text }`);
      }
      {
        const t = arg as { selector?: unknown; text?: unknown };
        if (typeof t.selector !== "string" || typeof t.text !== "string") {
          throw new Error(`playtest spec step ${index}: \`type\` requires { selector: string, text: string }`);
        }
        return { type: { selector: t.selector, text: substitute(t.text, vars) } };
      }
    case "press_key":
      if (typeof arg !== "string" || arg.length === 0) {
        throw new Error(`playtest spec step ${index}: \`press_key\` requires a key name string`);
      }
      return { press_key: arg, ...(typeof obj.hold_ms === "number" ? { hold_ms: obj.hold_ms } : {}) };
    case "scroll":
      if (!arg || typeof arg !== "object") {
        throw new Error(`playtest spec step ${index}: \`scroll\` requires { x?, y? }`);
      }
      {
        const s = arg as { x?: unknown; y?: unknown };
        if (s.x !== undefined && typeof s.x !== "number") {
          throw new Error(`playtest spec step ${index}: \`scroll.x\` must be a number`);
        }
        if (s.y !== undefined && typeof s.y !== "number") {
          throw new Error(`playtest spec step ${index}: \`scroll.y\` must be a number`);
        }
        return { scroll: { x: typeof s.x === "number" ? s.x : undefined, y: typeof s.y === "number" ? s.y : undefined } };
      }
    case "assert_text_contains":
      if (!arg || typeof arg !== "object") {
        throw new Error(`playtest spec step ${index}: \`assert_text_contains\` requires { selector?, text }`);
      }
      {
        const a = arg as { selector?: unknown; text?: unknown };
        if (typeof a.text !== "string" || a.text.length === 0) {
          throw new Error(`playtest spec step ${index}: \`assert_text_contains.text\` required`);
        }
        return {
          assert_text_contains: {
            selector: typeof a.selector === "string" ? a.selector : undefined,
            text: substitute(a.text, vars),
          },
        };
      }
    case "assert_text_not_contains":
      if (!arg || typeof arg !== "object") {
        throw new Error(`playtest spec step ${index}: \`assert_text_not_contains\` requires { selector?, text }`);
      }
      {
        const a = arg as { selector?: unknown; text?: unknown };
        if (typeof a.text !== "string" || a.text.length === 0) {
          throw new Error(`playtest spec step ${index}: \`assert_text_not_contains.text\` required`);
        }
        return {
          assert_text_not_contains: {
            selector: typeof a.selector === "string" ? a.selector : undefined,
            text: substitute(a.text, vars),
          },
        };
      }
    case "assert_no_console_error":
      return { assert_no_console_error: {} };
    case "assert_visually_matches_reference":
      if (!arg || typeof arg !== "object") {
        throw new Error(`playtest spec step ${index}: \`assert_visually_matches_reference\` requires { screenshot, reference_url, expected, min_score? }`);
      }
      {
        const a = arg as { screenshot?: unknown; reference_url?: unknown; expected?: unknown; min_score?: unknown };
        if (typeof a.screenshot !== "string" || a.screenshot.length === 0) {
          throw new Error(`playtest spec step ${index}: \`assert_visually_matches_reference.screenshot\` (name of a prior screenshot step) required`);
        }
        if (typeof a.reference_url !== "string") {
          throw new Error(`playtest spec step ${index}: \`assert_visually_matches_reference.reference_url\` must be an http(s) URL`);
        }
        // Substitute before validating the http(s) prefix so `${ref}` works.
        const refUrl = substitute(a.reference_url, vars);
        if (!/^https?:\/\//.test(refUrl)) {
          throw new Error(`playtest spec step ${index}: \`assert_visually_matches_reference.reference_url\` must be an http(s) URL`);
        }
        if (typeof a.expected !== "string" || a.expected.length === 0) {
          throw new Error(`playtest spec step ${index}: \`assert_visually_matches_reference.expected\` (description) required`);
        }
        const minScore = typeof a.min_score === "number" ? a.min_score : 4;
        if (minScore < 1 || minScore > 5) {
          throw new Error(`playtest spec step ${index}: \`assert_visually_matches_reference.min_score\` must be between 1 and 5 (got ${minScore})`);
        }
        return {
          assert_visually_matches_reference: {
            screenshot: a.screenshot,
            reference_url: refUrl,
            expected: substitute(a.expected, vars),
            min_score: minScore,
          },
        };
      }
    default:
      throw new Error(`playtest spec step ${index}: unhandled verb \`${verb}\``);
  }
}

/** Substitute `${var}` references using the provided variables. */
function substitute(s: string, vars: Record<string, string>): string {
  return s.replace(/\$\{([a-z_][a-z0-9_]*)\}/gi, (_match, name: string) => {
    const v = vars[name];
    return v === undefined ? `\${${name}}` : v;
  });
}

/**
 * Extract the verb name + argument shape for logging / result tracking.
 * Returns { verb, primary } where `primary` is the human-readable arg
 * the runner / logs surface (e.g. the URL for `navigate`).
 */
export function describeStep(step: PlaytestStep): { verb: string; primary: string } {
  const verb = Object.keys(step).find((k) => VERB_KEYS.has(k))!;
  const arg = (step as unknown as Record<string, unknown>)[verb];
  let primary: string;
  if (typeof arg === "string") primary = arg;
  else if (typeof arg === "number") primary = String(arg);
  else if (arg && typeof arg === "object") {
    const obj = arg as Record<string, unknown>;
    if (typeof obj.selector === "string") primary = obj.selector;
    else if (typeof obj.text === "string") primary = obj.text;
    else primary = JSON.stringify(obj);
  } else {
    primary = "";
  }
  return { verb, primary };
}
