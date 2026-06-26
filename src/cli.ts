#!/usr/bin/env node

/**
 * Playtest CLI — run acceptance tests from the command line.
 *
 * Usage:
 *   playtest run <spec.yaml>                 Run a spec from a file
 *   playtest run --help                       Show usage
 *
 * Environment:
 *   PLAYTEST_JUDGE_PROXY_URL                 Proxy URL for visual assertion judge (optional)
 *   ANTHROPIC_API_KEY                        For local visual assertions (optional)
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parsePlaytestSpec } from './playtest-spec.js';
import { runPlaytest } from './playtest-runner.js';

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
playtest-agent — Browser-based acceptance testing runner

Usage:
  playtest run <spec.yaml>         Run a spec from a file
  playtest run --help              Show this help

Environment:
  PLAYTEST_JUDGE_PROXY_URL         Proxy URL for visual assertion judge
  ANTHROPIC_API_KEY                For local visual assertions

Examples:
  playtest run my-spec.yaml
  ANTHROPIC_API_KEY=sk-... playtest run spec.yaml
    `);
    process.exit(0);
  }

  if (args[0] !== 'run') {
    console.error(`Unknown command: ${args[0]}`);
    console.error(`Try 'playtest run --help' for usage`);
    process.exit(1);
  }

  const specPath = args[1];
  if (!specPath) {
    console.error('Error: spec file path required');
    console.error(`Try 'playtest run --help' for usage`);
    process.exit(1);
  }

  try {
    const source = readFileSync(resolve(specPath), 'utf-8');
    const spec = parsePlaytestSpec(source);
    console.log(`Running: ${spec.name ?? specPath}`);
    console.log('');

    const result = await runPlaytest(spec);

    // Report step-by-step progress
    for (const step of result.steps) {
      const status = step.ok ? '✓' : '✗';
      console.log(`${status} ${step.verb}: ${step.primary} (${step.duration_ms}ms)`);
      if (!step.ok && step.error) {
        console.log(`  Error: ${step.error}`);
      }
    }

    console.log('');
    console.log(`Result: ${result.status.toUpperCase()}`);
    console.log(`Duration: ${result.duration_ms}ms`);

    if (result.screenshots.length > 0) {
      console.log(`Screenshots: ${result.screenshots.map((s) => s.path).join(', ')}`);
    }

    if (result.console_errors.length > 0) {
      console.log(`Console errors: ${result.console_errors.length}`);
      result.console_errors.slice(0, 3).forEach((e) => console.log(`  - ${e}`));
    }

    if (result.network_errors.length > 0) {
      console.log(`Network errors: ${result.network_errors.length}`);
      result.network_errors.slice(0, 3).forEach((e) => console.log(`  - ${e}`));
    }

    if (result.failure) {
      console.log(`\nFailed at step ${result.failure.step_index}: ${result.failure.message}`);
      process.exit(1);
    }

    process.exit(0);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Unhandled error: ${err}`);
  process.exit(1);
});
