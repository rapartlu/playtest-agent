/**
 * Playtest Agent — Browser-based acceptance testing runner for verifying deployed artefacts.
 *
 * This package exports two main modules:
 *
 * - `playtest-agent/spec`: YAML/JSON spec parser and types for declaring test steps
 * - `playtest-agent/runner`: Playwright-based runner that executes specs and collects evidence
 *
 * @example
 * ```typescript
 * import { parsePlaytestSpec } from 'playtest-agent/spec';
 * import { runPlaytest } from 'playtest-agent/runner';
 *
 * const spec = parsePlaytestSpec(`
 *   name: My App Test
 *   steps:
 *     - navigate: https://example.com
 *     - wait_for_selector: "h1"
 *     - assert_text_contains:
 *         text: "Welcome"
 * `);
 *
 * const result = await runPlaytest(spec);
 * console.log(result.status); // 'pass' or 'fail'
 * ```
 */

export * from './playtest-spec.js';
export * from './playtest-runner.js';
