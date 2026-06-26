/**
 * playtest-runner — unit tests using a hand-rolled Page double.
 *
 * The injected `Page` lets us exercise every verb + the assertion
 * paths without actually spinning up chromium (and without the
 * 150+MB chromium download in CI). The real playwright integration
 * is exercised separately by smoke-testing `orch playtest run`
 * against a fleet-owned URL (timeline page, the canary fixture).
 */

import { describe, it, expect, beforeEach } from "vitest";
import { runPlaytest } from "./playtest-runner.js";
import type { PlaytestSpec } from "./playtest-spec.js";

// ── Page double ──────────────────────────────────────────────────────────────

interface PageDoubleConfig {
  url: string;
  body: string;
  bodyText: string;
  selectors: Set<string>;
  visibleSelectors: Set<string>;
  textBySelector: Map<string, string>;
  consoleErrors: string[];
  networkErrors: string[];
  failOn?: Partial<Record<string, string>>;
}

function makePageDouble(cfg: Partial<PageDoubleConfig> = {}) {
  const state: PageDoubleConfig = {
    url: cfg.url ?? "https://example.com/",
    body: cfg.body ?? "<html><body>hello</body></html>",
    bodyText: cfg.bodyText ?? "hello",
    selectors: cfg.selectors ?? new Set(["body"]),
    visibleSelectors: cfg.visibleSelectors ?? new Set(["body"]),
    textBySelector: cfg.textBySelector ?? new Map([["body", cfg.bodyText ?? "hello"]]),
    consoleErrors: cfg.consoleErrors ?? [],
    networkErrors: cfg.networkErrors ?? [],
    failOn: cfg.failOn ?? {},
  };

  const consoleListeners: Array<(msg: { type: () => string; text: () => string }) => void> = [];
  const responseListeners: Array<(resp: { status: () => number; url: () => string }) => void> = [];
  const requestfailedListeners: Array<(req: { failure: () => { errorText: string } | null; url: () => string }) => void> = [];

  const page = {
    url: () => state.url,
    async goto(target: string) {
      if (state.failOn?.goto) throw new Error(state.failOn.goto);
      state.url = target;
      // Replay buffered console + network errors as page events
      for (const text of state.consoleErrors) {
        for (const l of consoleListeners) l({ type: () => "error", text: () => text });
      }
      for (const err of state.networkErrors) {
        for (const l of responseListeners) l({ status: () => 500, url: () => err });
      }
    },
    async waitForSelector(selector: string) {
      if (state.failOn?.waitForSelector) throw new Error(state.failOn.waitForSelector);
      if (!state.selectors.has(selector)) throw new Error(`Timeout waiting for selector "${selector}"`);
    },
    async waitForTimeout(_ms: number) { /* no-op in tests */ },
    async click(selector: string) {
      if (state.failOn?.click) throw new Error(state.failOn.click);
      if (!state.visibleSelectors.has(selector)) throw new Error(`Element "${selector}" not clickable`);
    },
    async fill(_selector: string, _text: string) { /* no-op */ },
    keyboard: {
      async down(_k: string) { /* no-op */ },
      async up(_k: string) { /* no-op */ },
      async press(_k: string) { /* no-op */ },
    },
    mouse: { async wheel(_x: number, _y: number) { /* no-op */ } },
    async isVisible(selector: string) { return state.visibleSelectors.has(selector); },
    async textContent(selector: string) {
      return state.textBySelector.get(selector) ?? null;
    },
    async screenshot(_opts: { fullPage: boolean }) { return Buffer.from("PNGDATA"); },
    on(event: string, listener: unknown) {
      if (event === "console") consoleListeners.push(listener as never);
      else if (event === "response") responseListeners.push(listener as never);
      else if (event === "requestfailed") requestfailedListeners.push(listener as never);
    },
  };
  return page as never;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("runPlaytest", () => {
  it("returns pass when every step succeeds", async () => {
    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com" },
        { wait_for_selector: "body" },
        { assert_selector_visible: "body" },
        { assert_text_contains: { text: "hello" } },
      ],
    };
    const result = await runPlaytest(spec, { injectedPage: makePageDouble() });
    expect(result.status).toBe("pass");
    expect(result.steps.length).toBe(4);
    expect(result.steps.every((s) => s.ok)).toBe(true);
    expect(result.failure).toBeUndefined();
  });

  it("aborts on the first failing assertion and records the failure", async () => {
    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com" },
        { assert_text_contains: { text: "this-substring-is-not-on-the-page" } },
        { assert_selector_visible: "body" }, // should never run
      ],
    };
    const result = await runPlaytest(spec, { injectedPage: makePageDouble() });
    expect(result.status).toBe("fail");
    expect(result.steps.length).toBe(2);
    expect(result.steps[0].ok).toBe(true);
    expect(result.steps[1].ok).toBe(false);
    expect(result.failure?.step_index).toBe(1);
    expect(result.failure?.verb).toBe("assert_text_contains");
  });

  it("reports wait_for_selector timeout as a structured failure", async () => {
    const page = makePageDouble({ selectors: new Set(["body"]) });
    const spec: PlaytestSpec = {
      steps: [{ navigate: "https://example.com" }, { wait_for_selector: "#never-appears" }],
    };
    const result = await runPlaytest(spec, { injectedPage: page });
    expect(result.status).toBe("fail");
    expect(result.failure?.verb).toBe("wait_for_selector");
    expect(result.failure?.message).toContain("never-appears");
  });

  it("press_key with hold_ms uses down + waitForTimeout + up", async () => {
    const calls: string[] = [];
    const page = makePageDouble();
    (page as unknown as { keyboard: { down: (k: string) => Promise<void>; up: (k: string) => Promise<void>; press: (k: string) => Promise<void> }; waitForTimeout: (ms: number) => Promise<void> }).keyboard = {
      async down(k: string) { calls.push(`down ${k}`); },
      async up(k: string) { calls.push(`up ${k}`); },
      async press(k: string) { calls.push(`press ${k}`); },
    };
    (page as unknown as { waitForTimeout: (ms: number) => Promise<void> }).waitForTimeout = async (ms: number) => { calls.push(`wait ${ms}`); };

    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com" },
        { press_key: "ArrowUp", hold_ms: 3000 },
        { press_key: "Enter" },
      ],
    };
    await runPlaytest(spec, { injectedPage: page });
    expect(calls).toEqual([
      "down ArrowUp",
      "wait 3000",
      "up ArrowUp",
      "press Enter",
    ]);
  });

  it("collects console.error messages and surfaces them via assert_no_console_error", async () => {
    const page = makePageDouble({ consoleErrors: ["TypeError: x is not a function"] });
    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com" },
        { assert_no_console_error: {} },
      ],
    };
    const result = await runPlaytest(spec, { injectedPage: page });
    expect(result.status).toBe("fail");
    expect(result.failure?.verb).toBe("assert_no_console_error");
    expect(result.console_errors.length).toBe(1);
  });

  it("collects HTTP >= 400 responses as network errors", async () => {
    const page = makePageDouble({ networkErrors: ["https://example.com/missing.js"] });
    const spec: PlaytestSpec = {
      steps: [{ navigate: "https://example.com" }],
    };
    const result = await runPlaytest(spec, { injectedPage: page });
    expect(result.status).toBe("pass"); // failed assets don't fail the run unless asserted
    expect(result.network_errors.length).toBe(1);
    expect(result.network_errors[0]).toContain("HTTP 500");
  });

  it("writes screenshots to disk and includes paths in the result", async () => {
    const { mkdtempSync, rmSync, existsSync } = await import("fs");
    const { tmpdir } = await import("os");
    const dir = mkdtempSync(`${tmpdir()}/playtest-test-`);
    try {
      const spec: PlaytestSpec = {
        steps: [
          { navigate: "https://example.com" },
          { screenshot: "after-load" },
        ],
      };
      const result = await runPlaytest(spec, {
        injectedPage: makePageDouble(),
        screenshotDir: dir,
      });
      expect(result.status).toBe("pass");
      expect(result.screenshots.length).toBe(1);
      expect(result.screenshots[0].name).toBe("after-load");
      expect(result.screenshots[0].path.endsWith("after-load.png")).toBe(true);
      expect(existsSync(result.screenshots[0].path)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("assert_url_matches passes on substring match, fails on miss", async () => {
    const passSpec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com/foo/bar" },
        { assert_url_matches: "/foo/" },
      ],
    };
    const failSpec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com/foo/bar" },
        { assert_url_matches: "/baz/" },
      ],
    };
    expect((await runPlaytest(passSpec, { injectedPage: makePageDouble() })).status).toBe("pass");
    const failResult = await runPlaytest(failSpec, { injectedPage: makePageDouble() });
    expect(failResult.status).toBe("fail");
    expect(failResult.failure?.verb).toBe("assert_url_matches");
  });

  it("assert_text_contains scoped to a selector uses that selector's textContent", async () => {
    const page = makePageDouble({
      textBySelector: new Map([
        ["body", "irrelevant body text"],
        ["#title", "Welcome to the driving game"],
      ]),
    });
    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com" },
        { assert_text_contains: { selector: "#title", text: "driving game" } },
      ],
    };
    expect((await runPlaytest(spec, { injectedPage: page })).status).toBe("pass");
  });

  it("assert_text_not_contains passes when the text is absent", async () => {
    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com" },
        { assert_text_not_contains: { text: "viewer failed to start" } },
      ],
    };
    expect((await runPlaytest(spec, { injectedPage: makePageDouble({ bodyText: "hello world" }) })).status).toBe("pass");
  });

  it("assert_text_not_contains FAILS loudly when the failure-mode text appears (the sjfcqoyt case)", async () => {
    const page = makePageDouble({
      textBySelector: new Map([
        ["body", "3D Landmark Viewer  The 3D viewer hit an error while starting: Cannot assign to read only property 'position' of object '#<Xl>'  Reload"],
      ]),
    });
    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://sjfcqoyt-landmarks.autonomous-fleet.workers.dev" },
        { assert_text_not_contains: { text: "viewer hit an error" } },
      ],
    };
    const result = await runPlaytest(spec, { injectedPage: page });
    expect(result.status).toBe("fail");
    expect(result.failure?.verb).toBe("assert_text_not_contains");
    expect(result.failure?.message).toContain("viewer hit an error");
    // Surrounding context in the error message so the operator sees what tripped it
    expect(result.failure?.message).toMatch(/3D viewer hit an error/);
  });

  it("assert_text_not_contains scoped to a selector only asserts that selector", async () => {
    const page = makePageDouble({
      textBySelector: new Map([
        ["body", "irrelevant text mentioning fail"],
        ["#error-overlay", ""], // overlay is empty when viewer healthy
      ]),
    });
    const spec: PlaytestSpec = {
      steps: [
        { navigate: "https://example.com" },
        { assert_text_not_contains: { selector: "#error-overlay", text: "fail" } },
      ],
    };
    expect((await runPlaytest(spec, { injectedPage: page })).status).toBe("pass");
  });

  describe("assert_visually_matches_reference (#2943)", () => {
    it("calls the judge with the prior screenshot + reference URL + expected; passes when score >= min_score", async () => {
      const { mkdtempSync, rmSync } = await import("fs");
      const { tmpdir } = await import("os");
      const dir = mkdtempSync(`${tmpdir()}/playtest-judge-test-`);
      try {
        const judgeCalls: Array<{ screenshotPath: string; referenceUrl: string; expected: string }> = [];
        const stubJudge = async (req: { screenshotPath: string; referenceUrl: string; expected: string }) => {
          judgeCalls.push(req);
          return { score: 4, reasoning: "looks like the reference" };
        };
        const spec: PlaytestSpec = {
          steps: [
            { navigate: "https://example.com" },
            { screenshot: "eiffel-shot" },
            {
              assert_visually_matches_reference: {
                screenshot: "eiffel-shot",
                reference_url: "https://example.com/eiffel.jpg",
                expected: "Eiffel Tower",
                min_score: 4,
              },
            },
          ],
        };
        const result = await runPlaytest(spec, {
          injectedPage: makePageDouble(),
          screenshotDir: dir,
          judge: stubJudge,
        });
        expect(result.status).toBe("pass");
        expect(judgeCalls).toHaveLength(1);
        expect(judgeCalls[0].screenshotPath).toContain("eiffel-shot.png");
        expect(judgeCalls[0].referenceUrl).toBe("https://example.com/eiffel.jpg");
        expect(judgeCalls[0].expected).toBe("Eiffel Tower");
        expect(result.judgements).toHaveLength(1);
        expect(result.judgements[0]).toMatchObject({
          screenshot: "eiffel-shot",
          score: 4,
          passed: true,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails the run when score is below min_score and records the verdict", async () => {
      const { mkdtempSync, rmSync } = await import("fs");
      const { tmpdir } = await import("os");
      const dir = mkdtempSync(`${tmpdir()}/playtest-judge-test-`);
      try {
        const stubJudge = async () => ({ score: 2, reasoning: "barely resembles — missing lattice + crisscross detail" });
        const spec: PlaytestSpec = {
          steps: [
            { navigate: "https://example.com" },
            { screenshot: "big-ben-shot" },
            {
              assert_visually_matches_reference: {
                screenshot: "big-ben-shot",
                reference_url: "https://example.com/big-ben.jpg",
                expected: "Big Ben clock tower",
                min_score: 4,
              },
            },
          ],
        };
        const result = await runPlaytest(spec, {
          injectedPage: makePageDouble(),
          screenshotDir: dir,
          judge: stubJudge,
        });
        expect(result.status).toBe("fail");
        expect(result.failure?.verb).toBe("assert_visually_matches_reference");
        expect(result.failure?.message).toContain("2/5");
        expect(result.failure?.message).toContain("min 4");
        expect(result.failure?.message).toContain("missing lattice");
        expect(result.judgements).toHaveLength(1);
        expect(result.judgements[0].passed).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("errors clearly when the named prior screenshot doesn't exist", async () => {
      const spec: PlaytestSpec = {
        steps: [
          { navigate: "https://example.com" },
          {
            assert_visually_matches_reference: {
              screenshot: "never-taken",
              reference_url: "https://example.com/x.jpg",
              expected: "thing",
            },
          },
        ],
      };
      const result = await runPlaytest(spec, {
        injectedPage: makePageDouble(),
        judge: async () => ({ score: 5, reasoning: "ok" }),
      });
      expect(result.status).toBe("fail");
      expect(result.failure?.message).toContain('prior screenshot "never-taken" not found');
    });
  });
});
