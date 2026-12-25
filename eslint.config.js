import js from "@eslint/js";
import tseslint from "typescript-eslint";

/**
 * Which folders under src/ may not import which (CLAUDE.md, "Boundaries").
 * The `files` lists must not overlap: for one rule, ESLint uses only the last
 * matching entry.
 */
const boundary = (files, folders, packages = []) => ({
  files,
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: packages.map((name) => ({ name, message: "Not from here: see Boundaries in CLAUDE.md." })),
        patterns: [{ group: folders.map((folder) => `**/${folder}/**`), message: "Not from here: see Boundaries in CLAUDE.md." }],
      },
    ],
  },
});

export default tseslint.config(
  {
    // evals/run-eval.mjs is the eval skill's runner scaffold, kept close to
    // upstream; its coach-specific hooks call the typed evals/coach-eval.ts.
    ignores: ["node_modules/**", ".vercel/**", "coverage/**", ".claude/**", "evals/run-eval.mjs"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "no-console": "error",
    },
  },
  {
    // The logger is the one place allowed to write to the console; the smoke
    // script prints the stream for a person to read.
    files: ["src/log.ts", "scripts/**/*.ts"],
    rules: { "no-console": "off" },
  },
  {
    files: ["src/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "TSAsExpression > TSTypeReference[typeName.name=/^(MemberId|GroupId)$/]",
          message: "Check the id with src/groups/ids.ts, so its type is true.",
        },
      ],
    },
  },
  boundary(["src/coach/**"], ["food", "groups", "handlers"], ["pg"]),
  boundary(["src/food/**"], ["coach", "groups", "handlers"], ["pg"]),
  boundary(["src/groups/**"], ["coach", "food", "subscription", "handlers"], ["@anthropic-ai/sdk", "../request.js"]),
  boundary(["src/handlers/reply.ts"], ["food", "groups"], ["pg"]),
  boundary(["src/handlers/food.ts"], ["coach", "groups"], ["pg"]),
  boundary(["src/handlers/groups.ts"], ["coach", "food", "subscription"], ["@anthropic-ai/sdk", "../request.js"]),
  // Shared code. src/deps.ts is left out: it builds everything.
  boundary(
    ["src/*.ts", "src/attest/**", "src/store/**", "src/subscription/**", "src/handlers/attest.ts"],
    ["groups", "handlers"],
    ["pg"],
  ),
  { files: ["src/deps.ts"], rules: { "no-restricted-imports": "off" } },
  {
    files: ["eslint.config.js"],
    ...tseslint.configs.disableTypeChecked,
  },
);
