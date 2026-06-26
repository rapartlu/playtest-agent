/**
 * Playtest runner — executes a PlaytestSpec against a real headless
 * browser, collects evidence (screenshots, console errors, network
 * failures, step latencies), and returns a structured result.
 *
 * Use cases:
 *  - Verifier-agent invokes via `orch playtest run <spec.yaml>` when a
 *    customer job has acceptance criteria that need actual interaction
 *    (the canonical incident: Rd5xhL2j v4 driving game shipped with
 *    inverted steering because the verifier only checked the URL
 *    returned 200).
 *  - Internal smoke tests of fleet-owned web surfaces (the timeline /
 *    hire-the-fleet pages, the dashboard).
 *  - Customer-driven acceptance assertions provided alongside spec
 *    files.
 *
 * Runs sequentially. Any assertion failure aborts the run; the
 * `screenshot` verb still triggers up to that point. Console errors +
 * network failures are collected throughout regardless of assertion
 * outcome and surfaced in the result.
 *
 * Playwright is loaded lazily so the orchestrator doesn't require the
 * chromium binary to be installed for module load — `orch playtest run`
 * gives a clear error message if `npx playwright install chromium`
 * hasn't been done.
 */

import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import type { Browser, BrowserContext, Page, ConsoleMessage, Response } from "playwright";
import { describeStep, type PlaytestSpec, type PlaytestStep } from "./playtest-spec.js";

/**
 * Visual-judge contract for assert_visually_matches_reference (#2943).
 * The judge receives a local screenshot path + a reference image URL +
 * a human description and returns a 1-5 recognisability score with
 * a short reasoning. Default implementation is `defaultClaudeJudge`
 * (uses ANTHROPIC_API_KEY). Tests inject a stub via RunOptions.judge.
 */
export interface VisualJudgeRequest {
  screenshotPath: string;
  referenceUrl: string;
  expected: string;
}
export interface VisualJudgeResult {
  /** 1-5: 5 = clearly identifiable, 4 = recognisable, 3 = somewhat resembles, 2 = barely, 1 = no. */
  score: number;
  /** Short justification (1-3 sentences). */
  reasoning: string;
}
export type VisualJudge = (req: VisualJudgeRequest) => Promise<VisualJudgeResult>;

export interface StepResult {
  verb: string;
  primary: string;
  ok: boolean;
  duration_ms: number;
  error?: string;
}

export interface PlaytestResult {
  status: "pass" | "fail";
  /** Spec.name when set, otherwise the file path or "<inline>" */
  name: string;
  duration_ms: number;
  steps: StepResult[];
  screenshots: Array<{ name: string; path: string }>;
  /** Console.error messages emitted by the page during the run. */
  console_errors: string[];
  /** Failed network requests (HTTP status >= 400 OR transport failure). */
  network_errors: string[];
  /** Short error message when status === "fail". */
  failure?: { step_index: number; verb: string; message: string };
  /**
   * Per-step results from assert_visually_matches_reference (#2943). Each
   * entry records the screenshot, the reference URL, the judge's 1-5 score
   * + reasoning, and whether it met the step's min_score threshold.
   */
  judgements: Array<{
    screenshot: string;
    reference_url: string;
    expected: string;
    score: number;
    reasoning: string;
    passed: boolean;
  }>;
}

export interface RunOptions {
  /** Directory to write screenshots into. Default: ./playtest-screenshots */
  screenshotDir?: string;
  /**
   * Override the global verb timeout (ms). Most verbs have their own
   * defaults (5000 for wait_for_selector, etc.); this is a hard ceiling.
   * Default 60000.
   */
  defaultTimeoutMs?: number;
  /**
   * Test seam — inject a Page directly. Used by unit tests to skip
   * the real browser spin-up. Production callers leave this unset.
   */
  injectedPage?: Page;
  /**
   * Visual judge for assert_visually_matches_reference steps (#2943).
   * Default uses Claude (via ANTHROPIC_API_KEY env). Tests inject a stub.
   */
  judge?: VisualJudge;
}

/**
 * Run a playtest spec against a freshly-launched headless chromium.
 * Returns a structured result; never throws on test failure (those
 * land in result.status === "fail" with details). Does throw on infra
 * errors (chromium not installed, spec malformed, etc.).
 */
export async function runPlaytest(
  spec: PlaytestSpec,
  opts: RunOptions = {},
): Promise<PlaytestResult> {
  const startedAt = Date.now();
  const screenshotDir = resolve(opts.screenshotDir ?? "./playtest-screenshots");
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? 60_000;

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page;
  const cleanup = async () => {
    if (context) await context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
  };

  if (opts.injectedPage) {
    page = opts.injectedPage;
  } else {
    let chromium: typeof import("playwright").chromium;
    try {
      ({ chromium } = await import("playwright"));
    } catch (err) {
      throw new Error(
        `playtest: failed to load playwright (${(err as Error).message}). ` +
          `Run \`npm install\` then \`npx playwright install chromium\`.`,
      );
    }
    try {
      browser = await chromium.launch({ headless: true });
    } catch (err) {
      throw new Error(
        `playtest: chromium failed to launch (${(err as Error).message}). ` +
          `Run \`npx playwright install chromium\` if you haven't.`,
      );
    }
    context = await browser.newContext({
      viewport: spec.viewport ?? { width: 1280, height: 720 },
    });
    page = await context.newPage();
  }

  const consoleErrors: string[] = [];
  const networkErrors: string[] = [];
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("response", (resp: Response) => {
    if (resp.status() >= 400) {
      networkErrors.push(`HTTP ${resp.status()} ${resp.url()}`);
    }
  });
  page.on("requestfailed", (req) => {
    networkErrors.push(`FAIL ${req.failure()?.errorText ?? "unknown"} ${req.url()}`);
  });

  const stepResults: StepResult[] = [];
  const screenshots: PlaytestResult["screenshots"] = [];
  const judgements: PlaytestResult["judgements"] = [];
  // Only construct the default Claude judge lazily, when a step actually
  // requests it — keeps test runs that don't use the verb completely
  // dependency-free.
  const judge = opts.judge ?? lazyDefaultJudge();
  let failure: PlaytestResult["failure"] = undefined;

  for (let i = 0; i < spec.steps.length; i++) {
    const step = spec.steps[i];
    const desc = describeStep(step);
    const stepStartedAt = Date.now();
    try {
      await runStep(page, step, {
        screenshotDir,
        defaultTimeoutMs,
        consoleErrors,
        networkErrors,
        screenshots,
        judgements,
        judge,
      });
      stepResults.push({
        verb: desc.verb,
        primary: desc.primary,
        ok: true,
        duration_ms: Date.now() - stepStartedAt,
      });
    } catch (err) {
      const message = (err as Error).message;
      stepResults.push({
        verb: desc.verb,
        primary: desc.primary,
        ok: false,
        duration_ms: Date.now() - stepStartedAt,
        error: message,
      });
      failure = { step_index: i, verb: desc.verb, message };
      break;
    }
  }

  await cleanup();

  return {
    status: failure ? "fail" : "pass",
    name: spec.name ?? "<inline>",
    duration_ms: Date.now() - startedAt,
    steps: stepResults,
    screenshots,
    console_errors: consoleErrors,
    network_errors: networkErrors,
    failure,
    judgements,
  };
}

interface RunStepCtx {
  screenshotDir: string;
  defaultTimeoutMs: number;
  consoleErrors: string[];
  networkErrors: string[];
  screenshots: PlaytestResult["screenshots"];
  judgements: PlaytestResult["judgements"];
  judge: VisualJudge;
}

/**
 * Build a default VisualJudge that routes through the fleet's proxy — same
 * pattern as the rest of the orchestrator's LLM calls. No ANTHROPIC_API_KEY
 * needed: the proxy URL points at one of the fleet's agent endpoints (which
 * has its own OAuth token wired in) and spawns Claude Code via the existing
 * PTY pipeline.
 *
 * Set `PLAYTEST_JUDGE_PROXY_URL` to the agent endpoint that should handle
 * judge calls (e.g. `http://claude-proxy-auditor-agent-1:3401` from within
 * the claude-proxy docker network). The Anthropic SDK is reused as a wire
 * shape only — `apiKey: "not-set"` because the proxy doesn't validate it,
 * fleet auth happens inside the agent container.
 *
 * Bound lazily so test paths that don't use the verb never trigger the SDK
 * import or require the env var.
 */
function lazyDefaultJudge(): VisualJudge {
  return async ({ screenshotPath, referenceUrl, expected }) => {
    const proxyUrl = process.env.PLAYTEST_JUDGE_PROXY_URL;
    if (!proxyUrl) {
      throw new Error(
        "assert_visually_matches_reference: PLAYTEST_JUDGE_PROXY_URL not set. The default judge routes through " +
        "the fleet's proxy via an agent endpoint (e.g. http://claude-proxy-auditor-agent-1:3401). " +
        "Set it in the playtest-runner env, or pass a `judge` via RunOptions for tests.",
      );
    }
    const Anthropic = (await import("@anthropic-ai/sdk")).default;
    // The proxy's auth-middleware gates /v1/messages on PROXY_API_KEY (compared
    // to the request's x-api-key header). The underlying Claude Code PTY
    // session uses its own OAuth token to actually call Anthropic. So we send
    // the proxy key on the wire; the proxy substitutes the agent's OAuth
    // internally. Without PROXY_API_KEY here the call 401s (issue #2980).
    const client = new Anthropic({
      baseURL: proxyUrl,
      apiKey: process.env.PROXY_API_KEY ?? "not-set",
      defaultHeaders: { "x-working-dir": "/tmp" },
    });
    const screenshotB64 = readFileSync(screenshotPath).toString("base64");
    // Wikimedia (a common reference-image host) rate-limits / 429s requests that
    // arrive without a descriptive User-Agent, per its UA policy. Node's default
    // fetch UA gets throttled hard, which surfaced as "failed to fetch reference
    // image: HTTP 429". Send a descriptive UA so reference fetches succeed.
    const refRes = await fetch(referenceUrl, {
      headers: {
        "User-Agent":
          "autonomous-fleet-playtest-judge/1.0 (https://autonomous-fleet.workers.dev; visual-recognition-qa)",
        Accept: "image/avif,image/webp,image/png,image/jpeg,*/*",
      },
    });
    if (!refRes.ok) {
      throw new Error(`failed to fetch reference image: HTTP ${refRes.status} ${referenceUrl}`);
    }
    const refType = refRes.headers.get("content-type")?.split(";")[0]?.trim() ?? "image/jpeg";
    const refBuf = Buffer.from(await refRes.arrayBuffer());
    const refB64 = refBuf.toString("base64");

    const prompt =
      `You are a visual quality judge. The first image is a rendered output from a 3D viewer. ` +
      `The second image is a reference photo of the real-world thing the output is supposed to depict. ` +
      `The expected description: "${expected}".\n\n` +
      `Rate the rendered output's RECOGNISABILITY as the described thing, on a 1-5 scale:\n` +
      `  5 = clearly identifiable, would be recognised in <1 second\n` +
      `  4 = recognisable, identification takes a moment\n` +
      `  3 = somewhat resembles the reference but missing key features\n` +
      `  2 = barely resembles; could be anything\n` +
      `  1 = does not resemble the reference at all\n\n` +
      `Respond in JSON only: {"score": N, "reasoning": "1-3 sentences"}. No prose around the JSON.`;

    type ImageBlock = { type: "image"; source: { type: "base64"; media_type: string; data: string } };
    type TextBlock = { type: "text"; text: string };

    const resp = await client.messages.create({
      // Model is selected by the proxy/agent — the agent's Claude Code session
      // uses whatever model is configured for that agent. We still pass a
      // value because the SDK requires it; the proxy ignores it in PTY mode.
      model: "claude-haiku-4-5-20251001",
      max_tokens: 400,
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: screenshotB64 } } as ImageBlock,
            { type: "image", source: { type: "base64", media_type: refType, data: refB64 } } as ImageBlock,
            { type: "text", text: prompt } as TextBlock,
          ] as never,
        },
      ],
    });

    const textBlock = resp.content.find((b) => b.type === "text");
    if (!textBlock || textBlock.type !== "text") throw new Error("judge returned no text content");
    const raw = textBlock.text.trim();
    // Tolerate triple-backtick wrapping the model sometimes uses.
    const json = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    let parsed: { score?: unknown; reasoning?: unknown };
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      throw new Error(`judge returned non-JSON: ${raw.slice(0, 200)}`);
    }
    const score = typeof parsed.score === "number" ? parsed.score : NaN;
    const reasoning = typeof parsed.reasoning === "string" ? parsed.reasoning : "";
    if (!Number.isFinite(score) || score < 1 || score > 5) {
      throw new Error(`judge returned invalid score: ${score} (raw: ${raw.slice(0, 200)})`);
    }
    return { score: Math.round(score), reasoning };
  };
}

async function runStep(page: Page, step: PlaytestStep, ctx: RunStepCtx): Promise<void> {
  const t = ctx.defaultTimeoutMs;

  if ("navigate" in step) {
    await page.goto(step.navigate, { waitUntil: "domcontentloaded", timeout: t });
    return;
  }
  if ("wait_for_selector" in step) {
    const timeout = Math.min(step.timeout_ms ?? 5000, 30000);
    await page.waitForSelector(step.wait_for_selector, { state: "visible", timeout });
    return;
  }
  if ("wait_ms" in step) {
    await page.waitForTimeout(step.wait_ms);
    return;
  }
  if ("click" in step) {
    await page.click(step.click, { timeout: t });
    return;
  }
  if ("type" in step) {
    await page.fill(step.type.selector, step.type.text, { timeout: t });
    return;
  }
  if ("press_key" in step) {
    if (step.hold_ms && step.hold_ms > 0) {
      await page.keyboard.down(step.press_key);
      await page.waitForTimeout(step.hold_ms);
      await page.keyboard.up(step.press_key);
    } else {
      await page.keyboard.press(step.press_key);
    }
    return;
  }
  if ("scroll" in step) {
    await page.mouse.wheel(step.scroll.x ?? 0, step.scroll.y ?? 0);
    return;
  }
  if ("assert_selector_visible" in step) {
    const visible = await page.isVisible(step.assert_selector_visible);
    if (!visible) {
      throw new Error(`selector "${step.assert_selector_visible}" not visible`);
    }
    return;
  }
  if ("assert_text_contains" in step) {
    const { selector, text } = step.assert_text_contains;
    const haystack = selector
      ? ((await page.textContent(selector, { timeout: t })) ?? "")
      : ((await page.textContent("body")) ?? "");
    if (!haystack.includes(text)) {
      const sample = haystack.slice(0, 200).replace(/\s+/g, " ");
      throw new Error(
        `expected ${selector ?? "body"} to contain "${text}" — got "${sample}${haystack.length > 200 ? "…" : ""}"`,
      );
    }
    return;
  }
  if ("assert_text_not_contains" in step) {
    const { selector, text } = step.assert_text_not_contains;
    const haystack = selector
      ? ((await page.textContent(selector, { timeout: t })) ?? "")
      : ((await page.textContent("body")) ?? "");
    if (haystack.includes(text)) {
      // Show ~80 chars of surrounding context so the operator can see
      // WHICH part of the page tripped the assertion (failure overlays
      // tend to be small; this gives enough context to identify them).
      const idx = haystack.indexOf(text);
      const start = Math.max(0, idx - 40);
      const end = Math.min(haystack.length, idx + text.length + 40);
      const context = haystack.slice(start, end).replace(/\s+/g, " ");
      throw new Error(
        `expected ${selector ?? "body"} to NOT contain "${text}" — found "…${context}…"`,
      );
    }
    return;
  }
  if ("assert_url_matches" in step) {
    const current = page.url();
    if (!current.includes(step.assert_url_matches)) {
      throw new Error(`expected URL to contain "${step.assert_url_matches}" — got "${current}"`);
    }
    return;
  }
  if ("assert_no_console_error" in step) {
    if (ctx.consoleErrors.length > 0) {
      throw new Error(
        `expected no console.error — got ${ctx.consoleErrors.length}: ${ctx.consoleErrors.slice(0, 3).map((e) => JSON.stringify(e.slice(0, 80))).join(", ")}`,
      );
    }
    return;
  }
  if ("screenshot" in step) {
    const safeName = step.screenshot.replace(/[^a-z0-9-]/gi, "-");
    const path = join(ctx.screenshotDir, `${safeName}.png`);
    mkdirSync(dirname(path), { recursive: true });
    const buf = await page.screenshot({ fullPage: false });
    writeFileSync(path, buf);
    ctx.screenshots.push({ name: step.screenshot, path });
    return;
  }
  if ("assert_visually_matches_reference" in step) {
    const { screenshot: screenshotName, reference_url, expected, min_score } = step.assert_visually_matches_reference;
    const minScore = min_score ?? 4;
    const shot = ctx.screenshots.find((s) => s.name === screenshotName);
    if (!shot) {
      throw new Error(
        `assert_visually_matches_reference: prior screenshot "${screenshotName}" not found. Add a \`screenshot: ${screenshotName}\` step earlier in the spec.`,
      );
    }
    if (!ctx.judge) {
      throw new Error(
        `assert_visually_matches_reference: no LLM judge configured. Set ANTHROPIC_API_KEY in the runner env or inject a `+
        `\`judge\` via RunOptions for tests.`,
      );
    }
    const judgement = await ctx.judge({
      screenshotPath: shot.path,
      referenceUrl: reference_url,
      expected,
    });
    ctx.judgements.push({
      screenshot: screenshotName,
      reference_url,
      expected,
      score: judgement.score,
      reasoning: judgement.reasoning,
      passed: judgement.score >= minScore,
    });
    if (judgement.score < minScore) {
      throw new Error(
        `visual score ${judgement.score}/5 below min ${minScore} for "${expected}" — judge said: ${judgement.reasoning.slice(0, 200)}`,
      );
    }
    return;
  }
  // exhaustive
  const v: never = step;
  void v;
  throw new Error(`unreachable: unknown step`);
}
