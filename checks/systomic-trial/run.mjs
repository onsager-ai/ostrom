import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dashboardFiles = [
  "src/platform/dashboard-v2.html",
  "src/platform/dashboard.html",
  "src/cli/dashboard.html",
];
const iosDir = "apps/ios/src";
const versions = { systomic: "0.4.0", stylelint: "18.1.0", oxlint: "1.96.0" };
const tokens = {
  source: "brand/tokens.css",
  spacing: 4,
  radii: { badge: 6, control: 8, card: 12, sheet: 16, pill: 999 },
  fontSizes: { control: 15, body: 16, "card-title": 18, "section-title": 22, "page-title": 28 },
  baseFontSize: 16,
  hitSlop: 44,
  maxBlur: { filter: 20, backdrop: 20 },
};
const coverage = [
  `The primary and legacy web dashboards (${dashboardFiles.map((file) => `\`${file}\``).join(", ")}) use inline CSS and vanilla JavaScript, with no React, JSX, TSX, or Tailwind. The 13 \`systomic/stylelint\` rules scan inline \`<style>\` blocks with original HTML line numbers. Inline style attributes and JavaScript are outside the CSS scan.`,
  "In `systomic@0.4.0`, `systomic/no-hardcoded-values` is an Oxlint JSX rule. It runs in the `apps/ios/src/**/*.{ts,tsx}` scan and is unavailable in the Stylelint scan of HTML `<style>` blocks.",
  "`@systomic-*` JSDoc component annotations apply to JSX and TSX components. The vanilla HTML and CSS dashboards have no annotation coverage.",
];

function runLint(toolDir, tool, args, env = process.env) {
  const result = spawnSync(path.join(toolDir, "node_modules/.bin", tool), args, {
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const failure = result.error?.message ?? result.signal ?? `exit ${result.status}`;
    throw new Error(`${tool} failed (${failure})\n${result.stderr || result.stdout || ""}`);
  }
  return result;
}

function scanDashboards(toolDir, tempDir) {
  const sources = new Map();
  for (const file of dashboardFiles) {
    const html = fs.readFileSync(file, "utf8");
    for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      const before = html.slice(0, match.index + match[0].indexOf(">") + 1);
      const lineCount = before.split("\n").length - 1;
      const columnOffset = before.length - before.lastIndexOf("\n") - 1;
      const css = path.join(tempDir, `style-${sources.size}.css`);
      fs.writeFileSync(css, "\n".repeat(lineCount) + " ".repeat(columnOffset) + match[1]);
      sources.set(css, file);
    }
  }

  const output = path.join(tempDir, "stylelint.json");
  runLint(toolDir, "stylelint", [
    "--config", "checks/systomic-trial/stylelint.config.mjs",
    "--formatter", "json", "--output-file", output, ...sources.keys(),
  ], { ...process.env, SYSTOMIC_TOOL_DIR: toolDir });
  if (!fs.existsSync(output)) throw new Error("Stylelint did not write its JSON report");

  let results;
  try {
    results = JSON.parse(fs.readFileSync(output, "utf8"));
  } catch (error) {
    throw new Error(`Invalid Stylelint JSON report: ${error.message}`);
  }
  if (!Array.isArray(results) || results.length !== sources.size) {
    throw new Error("Stylelint did not report on every extracted CSS block");
  }
  return results.flatMap(({ source, warnings, invalidOptionWarnings, parseErrors }) => {
    const file = sources.get(path.resolve(source));
    if (!file) throw new Error(`Unknown Stylelint source: ${source}`);
    const errors = [...invalidOptionWarnings, ...parseErrors];
    if (errors.length) throw new Error(`Stylelint could not scan ${file}: ${JSON.stringify(errors)}`);
    return warnings.map(({ line, column, rule, severity, text }) => ({
      file, line, column, rule, severity, text,
    }));
  });
}

function scanIos(toolDir, tempDir) {
  const { spacing, radii, fontSizes, baseFontSize, hitSlop, maxBlur } = tokens;
  const config = {
    jsPlugins: [path.resolve(toolDir, "node_modules/systomic/lib/index.js")],
    categories: {
      correctness: "off",
      suspicious: "off",
      pedantic: "off",
      perf: "off",
      style: "off",
      restriction: "off",
      nursery: "off",
    },
    rules: {
      "systomic/animated-icon-swap": "warn",
      "systomic/animated-text-swap": "warn",
      "systomic/animation-duration": "warn",
      "systomic/component-overrides": "warn",
      "systomic/concentric-radius": ["warn", { spacing, radii }],
      "systomic/dropdown-scroll-padding": "warn",
      "systomic/enforce-skeleton": "warn",
      "systomic/focus-visible": "warn",
      "systomic/hit-slop": ["warn", { minSize: hitSlop, spacing }],
      "systomic/input-font-size": "warn",
      "systomic/interactive-cursor": "warn",
      "systomic/interactive-select-none": "warn",
      "systomic/letter-spacing": ["warn", { baseFontSize, fontSizes }],
      "systomic/max-blur": ["warn", { limits: maxBlur }],
      "systomic/no-conditional-exit-content": "warn",
      "systomic/no-conditional-overlay": "warn",
      "systomic/no-hardcoded-values": ["warn", {
        spacing, radii, fontSizes, extendTailwind: false, lengths: true, colors: true,
      }],
      "systomic/origin-aware-scale": "warn",
      "systomic/prefer-dvh": "warn",
      "systomic/prefer-temporal": "warn",
      "systomic/prefer-temporal-over-libraries": "warn",
      "systomic/prefer-transition": "warn",
      "systomic/required-parent": "warn",
      "systomic/required-parts": "warn",
      "systomic/tabular-nums": "warn",
    },
  };
  const configPath = path.join(tempDir, ".oxlintrc.json");
  fs.writeFileSync(configPath, JSON.stringify(config));

  const { stdout, stderr } = runLint(toolDir, "oxlint", ["-c", configPath, "--format", "json", iosDir]);
  let report;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Invalid Oxlint JSON report: ${error.message}\n${stderr}`);
  }
  if (!Array.isArray(report?.diagnostics) || !(report.number_of_files > 0)) {
    throw new Error(`Oxlint did not report diagnostics for an iOS file scan\n${stderr}`);
  }

  const findings = [];
  for (const { code, filename, labels, severity, message, help } of report.diagnostics) {
    const match = /^systomic\(([^)]+)\)$/.exec(code);
    if (!match) continue;
    const { line, column } = labels[0].span;
    findings.push({
      file: path.relative(process.cwd(), path.resolve(filename)),
      line, column, rule: `systomic/${match[1]}`, severity, text: message, help,
    });
  }
  return findings;
}

function markdownText(text) {
  return text.replace(/\s+/g, " ").replace(/[&<>]/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;",
  })[char]).replace(/[\\`*_\[\]~]/g, "\\$&");
}

function writeReports(outDir, findings) {
  const summary = {};
  for (const [surface, entries] of Object.entries(findings)) {
    entries.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column
      || a.rule.localeCompare(b.rule) || a.text.localeCompare(b.text));
    const counts = new Map();
    for (const { rule } of entries) counts.set(rule, (counts.get(rule) ?? 0) + 1);
    summary[surface] = { total: entries.length, byRule: Object.fromEntries([...counts].sort()) };
  }

  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const timestamp = new Date().toISOString();
  const runner = process.env.RUNNER_OS ? `${process.env.RUNNER_OS} ${process.env.RUNNER_ARCH}` : `${os.platform()} ${os.arch()}`;
  const report = { commit, timestamp, runner, versions, tokens, coverage, summary, findings };
  const lines = [
    "# Systomic UI trial",
    "",
    `- Commit \`${commit}\``,
    `- Generated ${timestamp} on ${runner}`,
    `- Tools ${Object.entries(versions).map(([tool, version]) => `\`${tool}@${version}\``).join(", ")}`,
    "",
    "## Coverage and limitations",
    "",
    ...coverage.map((note) => `- ${note}`),
    "",
    "## Summary",
    "",
    "| Surface | Rule | Findings |",
    "| --- | --- | ---: |",
  ];
  const surfaces = { dashboards: "Web dashboards", ios: "iOS preview" };
  for (const [surface, { total, byRule }] of Object.entries(summary)) {
    lines.push(`| ${surfaces[surface]} | **Total** | ${total} |`);
    for (const [rule, count] of Object.entries(byRule)) {
      lines.push(`| ${surfaces[surface]} | \`${rule}\` | ${count} |`);
    }
  }

  for (const [surface, entries] of Object.entries(findings)) {
    lines.push("", `## ${surfaces[surface]}`, "");
    if (!entries.length) lines.push("No findings.");
    let currentFile;
    for (const { file, line, column, rule, text } of entries) {
      if (file !== currentFile) {
        if (currentFile) lines.push("");
        lines.push(`### \`${file}\``, "");
        currentFile = file;
      }
      lines.push(`- \`${file}:${line}:${column}\` \`${rule}\` ${markdownText(text)}`);
    }
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "findings.json"), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, "findings.md"), `${lines.join("\n")}\n`);
}

const [toolFlag, toolDir, outFlag, outDir, ...extra] = process.argv.slice(2);
if (toolFlag !== "--tool-dir" || !toolDir || outFlag !== "--out-dir" || !outDir || extra.length) {
  throw new Error("Usage: node checks/systomic-trial/run.mjs --tool-dir <dir> --out-dir <dir>");
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "systomic-trial-"));
try {
  const tools = path.resolve(toolDir);
  writeReports(outDir, {
    dashboards: scanDashboards(tools, tempDir),
    ios: scanIos(tools, tempDir),
  });
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
