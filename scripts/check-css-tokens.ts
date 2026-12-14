import { readFileSync } from "node:fs";
import { appThemeCss } from "../packages/protocol/src/theme.ts";
import { sourceFiles } from "./source-files.ts";

const tokensFile = "apps/web/src/theme-tokens.css";
const referenceFile = "packages/protocol/src/theme.ts";

const files = sourceFiles.filter(
  (file) => file.startsWith("apps/web/src/") || file.startsWith("apps/desktop/src/pages/"),
);

const isStyleSheet = (file: string) => file.endsWith(".css") && file !== tokensFile;

const isSource = (file: string) =>
  /\.(css|tsx?)$/.test(file) && file !== tokensFile && !file.includes(".test.") && !file.endsWith(".generated.ts");

const rules: ReadonlyArray<{ readonly pattern: RegExp; readonly message: string; readonly outsideKeyframes?: true }> = [
  {
    pattern: /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|light-dark)\([^)]*\)/g,
    message: "colour",
  },
  { pattern: /(?<![\w-])-?\d*\.?\d+(?:px|r?em)\b/g, message: "length" },
  { pattern: /(?<![\w-])\d*\.?\d+m?s\b/g, message: "duration" },
  { pattern: /font-weight:\s*\d+/g, message: "font weight" },
  { pattern: /line-height:\s*(?![01](?![.\d]))\d*\.?\d+(?![\w%])/g, message: "line height" },
  { pattern: /z-index:\s*-?[1-9]\d*/g, message: "layer" },
  { pattern: /opacity:\s*(?![01](?![.\d]))\d*\.?\d+/g, message: "opacity", outsideKeyframes: true },
];

const blank = (text: string) => text.replace(/[^\n]/g, " ");

const blankComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, blank);

const blankMediaPreludes = (css: string) => css.replace(/@(?:media|container|supports)[^{]*/g, blank);

const blankStrings = (css: string) => css.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, blank);

const depthChange = (char: string | undefined) => (char === "{" ? 1 : 0) - (char === "}" ? 1 : 0);

const blankKeyframes = (css: string) => {
  let result = css;

  for (const start of css.matchAll(/@keyframes[^{]*\{/g)) {
    let depth = 1;
    let end = (start.index ?? 0) + start[0].length;

    while (depth > 0 && end < css.length) {
      depth += depthChange(css[end]);
      end += 1;
    }

    result = result.slice(0, start.index) + blank(css.slice(start.index, end)) + result.slice(end);
  }

  return result;
};

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

const tokens = readFileSync(tokensFile, "utf8");

const declared = new Set([...tokens.matchAll(/^\s+(--[a-z0-9-]+):/gm)].map((match) => match[1] ?? ""));

const sources = files.filter(isSource).map((file) => ({ file, text: readFileSync(file, "utf8") }));

const webLibraryTokens = new Set(["--anchor-width", "--available-height", "--color-emerald-500"]);

const allowed = new Set([
  ...declared,
  ...sources.flatMap(({ text }) =>
    [...text.matchAll(/(?:^|[\s{;"'[])(--[a-z0-9-]+)(?=\s*:|["'])/gm)].map((match) => match[1] ?? ""),
  ),
]);

const literalViolations = files.filter(isStyleSheet).flatMap((file) => {
  const css = blankMediaPreludes(blankComments(readFileSync(file, "utf8")));
  const unquoted = blankStrings(css);
  const withoutKeyframes = blankKeyframes(unquoted);

  return rules.flatMap((rule) =>
    Array.from((rule.outsideKeyframes ? withoutKeyframes : unquoted).matchAll(rule.pattern), (match) => ({
      file,
      line: lineOf(unquoted, match.index ?? 0),
      message: `literal ${rule.message} ${match[0]}; use a token from ${tokensFile}`,
    })),
  );
});

const unknownViolations = [{ file: tokensFile, text: tokens }, ...sources].flatMap(({ file, text }) =>
  Array.from(text.matchAll(/var\(\s*(--[a-z0-9-]+)(?=\s*[,)])/g))
    .filter((match) => {
      const name = match[1] ?? "";

      return !allowed.has(name) && !(file.startsWith("apps/web/") && webLibraryTokens.has(name));
    })
    .map((match) => ({
      file,
      line: lineOf(text, match.index ?? 0),
      message: `unknown token ${match[1]}; use one from ${tokensFile} or define it in ${referenceFile}`,
    })),
);

const violations = [...literalViolations, ...unknownViolations];

if (tokens !== appThemeCss())
  violations.push({ file: tokensFile, line: 1, message: "theme output differs from " + referenceFile });

for (const violation of violations) console.error(violation.file + ":" + violation.line + " " + violation.message);

console.log(declared.size + " theme tokens; " + violations.length + " design system problems");

if (violations.length) process.exitCode = 1;
