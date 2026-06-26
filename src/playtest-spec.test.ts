/**
 * playtest-spec — unit tests for the YAML parser + verb validator.
 *
 * The validator is the spec's contract: define-agent (and human
 * authors) should get a clear error pointing at the bad step the
 * moment something is malformed, not a runtime crash 30s into
 * a chromium launch.
 */

import { describe, it, expect } from "vitest";
import { parsePlaytestSpec, describeStep } from "./playtest-spec.js";

describe("parsePlaytestSpec", () => {
  it("parses a minimal valid spec", () => {
    const spec = parsePlaytestSpec(`
steps:
  - navigate: "https://example.com"
  - wait_for_selector: "body"
  - assert_text_contains: { text: "hello" }
`);
    expect(spec.steps.length).toBe(3);
    expect(spec.steps[0]).toEqual({ navigate: "https://example.com" });
    expect(spec.steps[1]).toEqual({ wait_for_selector: "body" });
  });

  it("preserves wait_for_selector.timeout_ms sibling option", () => {
    const spec = parsePlaytestSpec(`
steps:
  - wait_for_selector: "canvas"
    timeout_ms: 10000
`);
    expect(spec.steps[0]).toEqual({ wait_for_selector: "canvas", timeout_ms: 10000 });
  });

  it("preserves press_key.hold_ms sibling option", () => {
    const spec = parsePlaytestSpec(`
steps:
  - press_key: "ArrowUp"
    hold_ms: 3000
`);
    expect(spec.steps[0]).toEqual({ press_key: "ArrowUp", hold_ms: 3000 });
  });

  it("interpolates \\${deployed_url} via variables", () => {
    const spec = parsePlaytestSpec(
      `steps:\n  - navigate: "\${deployed_url}/play"\n  - assert_text_contains: { text: "Welcome to \${title}" }\n`,
      { deployed_url: "https://customer.workers.dev", title: "the game" },
    );
    expect(spec.steps[0]).toEqual({ navigate: "https://customer.workers.dev/play" });
    expect((spec.steps[1] as { assert_text_contains: { text: string } }).assert_text_contains.text).toBe(
      "Welcome to the game",
    );
  });

  it("leaves \\${var} untouched when the variable is not provided", () => {
    const spec = parsePlaytestSpec(`steps:\n  - navigate: "\${missing_var}/x"\n`);
    expect(spec.steps[0]).toEqual({ navigate: "${missing_var}/x" });
  });

  it("rejects a missing steps array", () => {
    expect(() => parsePlaytestSpec(`name: foo`)).toThrow(/missing or non-array `steps`/);
  });

  it("names the offending step index in unknown-verb errors", () => {
    expect(() =>
      parsePlaytestSpec(`
steps:
  - navigate: "https://example.com"
  - turbo_boost: "ArrowUp"
`),
    ).toThrow(/step 1: no known verb/);
  });

  it("rejects empty navigate", () => {
    expect(() => parsePlaytestSpec(`steps:\n  - navigate: ""\n`)).toThrow(/non-empty string/);
  });

  it("rejects wait_ms with a negative value", () => {
    expect(() => parsePlaytestSpec(`steps:\n  - wait_ms: -1\n`)).toThrow(/non-negative number/);
  });

  it("rejects type without selector or text", () => {
    expect(() =>
      parsePlaytestSpec(`
steps:
  - type:
      selector: "#input"
`),
    ).toThrow(/selector: string, text: string/);
  });

  it("rejects scroll with non-numeric coords", () => {
    expect(() =>
      parsePlaytestSpec(`
steps:
  - scroll: { x: "down" }
`),
    ).toThrow(/scroll.x.*must be a number/);
  });

  it("rejects assert_text_contains without text", () => {
    expect(() =>
      parsePlaytestSpec(`
steps:
  - assert_text_contains: { selector: "#x" }
`),
    ).toThrow(/assert_text_contains.text.*required/);
  });

  it("accepts assert_text_not_contains with text", () => {
    const spec = parsePlaytestSpec(`steps:\n  - assert_text_not_contains: { text: "fail" }\n`);
    expect(spec.steps[0]).toEqual({ assert_text_not_contains: { selector: undefined, text: "fail" } });
  });

  it("accepts assert_text_not_contains with selector + text", () => {
    const spec = parsePlaytestSpec(`steps:\n  - assert_text_not_contains: { selector: "#error", text: "fail" }\n`);
    expect(spec.steps[0]).toEqual({ assert_text_not_contains: { selector: "#error", text: "fail" } });
  });

  it("rejects assert_text_not_contains without text", () => {
    expect(() =>
      parsePlaytestSpec(`steps:\n  - assert_text_not_contains: { selector: "#x" }\n`),
    ).toThrow(/assert_text_not_contains.text.*required/);
  });

  it("interpolates variables into assert_text_not_contains.text", () => {
    const spec = parsePlaytestSpec(
      `steps:\n  - assert_text_not_contains: { text: "\${bad}" }\n`,
      { bad: "viewer failed to start" },
    );
    expect((spec.steps[0] as { assert_text_not_contains: { text: string } }).assert_text_not_contains.text).toBe(
      "viewer failed to start",
    );
  });

  it("accepts assert_visually_matches_reference with required fields + default min_score", () => {
    const spec = parsePlaytestSpec(`
steps:
  - screenshot: shot1
  - assert_visually_matches_reference:
      screenshot: shot1
      reference_url: https://example.com/big-ben.jpg
      expected: "Big Ben — Westminster's clock tower"
`);
    expect(spec.steps[1]).toEqual({
      assert_visually_matches_reference: {
        screenshot: "shot1",
        reference_url: "https://example.com/big-ben.jpg",
        expected: "Big Ben — Westminster's clock tower",
        min_score: 4,
      },
    });
  });

  it("honours an explicit min_score on assert_visually_matches_reference", () => {
    const spec = parsePlaytestSpec(`
steps:
  - assert_visually_matches_reference:
      screenshot: shot
      reference_url: https://example.com/x.jpg
      expected: "thing"
      min_score: 3
`);
    expect((spec.steps[0] as { assert_visually_matches_reference: { min_score: number } }).assert_visually_matches_reference.min_score).toBe(3);
  });

  it("rejects assert_visually_matches_reference without screenshot/reference_url/expected", () => {
    expect(() =>
      parsePlaytestSpec(`steps:\n  - assert_visually_matches_reference: { reference_url: "https://x.com/y.jpg", expected: "thing" }\n`),
    ).toThrow(/screenshot.*required/);
    expect(() =>
      parsePlaytestSpec(`steps:\n  - assert_visually_matches_reference: { screenshot: s, expected: "thing" }\n`),
    ).toThrow(/reference_url.*http/);
    expect(() =>
      parsePlaytestSpec(`steps:\n  - assert_visually_matches_reference: { screenshot: s, reference_url: "https://x.com/y.jpg" }\n`),
    ).toThrow(/expected.*required/);
  });

  it("rejects non-http reference_url", () => {
    expect(() =>
      parsePlaytestSpec(`steps:\n  - assert_visually_matches_reference: { screenshot: s, reference_url: "ftp://x.com/y.jpg", expected: "t" }\n`),
    ).toThrow(/must be an http\(s\) URL/);
  });

  it("rejects min_score outside 1-5", () => {
    expect(() =>
      parsePlaytestSpec(`steps:\n  - assert_visually_matches_reference: { screenshot: s, reference_url: "https://x.com/y.jpg", expected: "t", min_score: 6 }\n`),
    ).toThrow(/between 1 and 5/);
  });

  it("interpolates variables into reference_url and expected", () => {
    const spec = parsePlaytestSpec(
      `steps:\n  - assert_visually_matches_reference: { screenshot: s, reference_url: "\${ref}", expected: "render of \${name}" }\n`,
      { ref: "https://example.com/eiffel.jpg", name: "Eiffel Tower" },
    );
    const step = spec.steps[0] as { assert_visually_matches_reference: { reference_url: string; expected: string } };
    expect(step.assert_visually_matches_reference.reference_url).toBe("https://example.com/eiffel.jpg");
    expect(step.assert_visually_matches_reference.expected).toBe("render of Eiffel Tower");
  });
});

describe("describeStep", () => {
  it("returns the verb name and a primary arg for logging", () => {
    expect(describeStep({ navigate: "https://x.com" })).toEqual({ verb: "navigate", primary: "https://x.com" });
    expect(describeStep({ wait_ms: 500 })).toEqual({ verb: "wait_ms", primary: "500" });
    expect(describeStep({ press_key: "Enter" })).toEqual({ verb: "press_key", primary: "Enter" });
    expect(describeStep({ type: { selector: "#x", text: "hi" } })).toEqual({ verb: "type", primary: "#x" });
    expect(describeStep({ assert_text_contains: { text: "ok" } })).toEqual({
      verb: "assert_text_contains",
      primary: "ok",
    });
  });
});
