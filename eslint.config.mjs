import eslint from "@eslint/js";
import importX from "eslint-plugin-import-x";
import globals from "globals";
import security from "eslint-plugin-security";
import sonarjs from "eslint-plugin-sonarjs";
import unicorn from "eslint-plugin-unicorn";
import tseslint from "typescript-eslint";

const typedFiles = ["extensions/**/*.ts", "pi-overlay/*.ts"];

export default tseslint.config(
  {
    // extensions/otel is a vendored Apache-2.0 fork with its own toolchain
    // (extensions/otel/package.json). Linting it here would force a style
    // rewrite that destroys diffability against upstream.
    ignores: [
      "node_modules/**",
      "coverage/**",
      "patches/**",
      // These opt-in/separately installed packages are checked with their own dependencies.
      "extensions/gemini-web/**",
      "extensions/otel/**",
      "packages/pi-*/dist/**",
      "pi-overlay/versions/**",
      // Type-checked by upstream's tsgo inside a Pi source tree, where its imports resolve.
      "pi-overlay/skill-management.ts",
    ],
  },
  eslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs,ts,mts,cts}"],
    languageOptions: {
      globals: {
        console: "readonly",
        performance: "readonly",
        process: "readonly",
        structuredClone: "readonly",
        URL: "readonly",
      },
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  ...tseslint.configs.strictTypeChecked.map((config) => ({ ...config, files: typedFiles })),
  ...tseslint.configs.stylisticTypeChecked.map((config) => ({ ...config, files: typedFiles })),
  {
    files: ["extensions/**/*.{ts,mjs}", "pi-overlay/*.{ts,mjs}"],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "import-x": importX,
      security,
      sonarjs,
      unicorn,
    },
    rules: {
      "import-x/consistent-type-specifier-style": ["error", "prefer-top-level"],
      "import-x/no-duplicates": "error",
      "max-len": [
        "error",
        { code: 120, ignoreComments: true, ignoreStrings: true, ignoreTemplateLiterals: true, ignoreUrls: true },
      ],
      "security/detect-buffer-noassert": "error",
      "security/detect-child-process": "error",
      "security/detect-disable-mustache-escape": "error",
      "security/detect-eval-with-expression": "error",
      "security/detect-new-buffer": "error",
      "security/detect-no-csrf-before-method-override": "error",
      "security/detect-non-literal-regexp": "error",
      "security/detect-pseudoRandomBytes": "error",
      "sonarjs/cognitive-complexity": ["error", 15],
      "sonarjs/no-duplicated-branches": "error",
      "sonarjs/no-identical-conditions": "error",
      "sonarjs/no-identical-expressions": "error",
      "unicorn/consistent-function-scoping": "error",
      "unicorn/filename-case": ["error", { case: "kebabCase" }],
      "unicorn/no-abusive-eslint-disable": "error",
      "unicorn/prefer-node-protocol": "error",
    },
  },
  {
    files: typedFiles,
    rules: {
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      "@typescript-eslint/no-confusing-void-expression": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    files: ["extensions/router/**/*.{ts,mjs}"],
    rules: {
      "max-len": "off",
      "sonarjs/cognitive-complexity": ["error", 60],
      "unicorn/consistent-function-scoping": "off",
    },
  },
  {
    files: ["extensions/router/**/*.ts"],
    ignores: ["extensions/router/core/lease-machine.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "AssignmentExpression[left.type='MemberExpression'][left.property.name=/^(active|lifecycle|parentLease)$/]",
          message: "Lease snapshots are immutable; send a transition to the lease owner.",
        },
        {
          selector:
            "AssignmentExpression[left.type='MemberExpression'][left.property.value=/^(active|lifecycle|parentLease)$/]",
          message: "Lease snapshots are immutable; send a transition to the lease owner.",
        },
        {
          selector:
            "AssignmentExpression > MemberExpression.left MemberExpression[property.name=/^(active|lifecycle|parentLease|safetyEvidence)$/]",
          message: "Nested lease snapshots are immutable; send a transition to the lease owner.",
        },
        {
          selector: "AssignmentExpression[left.type='MemberExpression'][left.object.name='active']",
          message: "Active lease snapshots are immutable; send a transition to the lease owner.",
        },
        {
          selector: "AssignmentExpression[left.type='Identifier'][left.name='state']",
          message: "The XState lease owner is the only mutable lease store.",
        },
        {
          selector: "VariableDeclaration[kind='let'] > VariableDeclarator[id.name='state']",
          message: "Read lease state from the XState owner instead of maintaining a second store.",
        },
        {
          selector: "CallExpression[callee.name=/^(installLease|markManualOverride|setHardBoundary)$/]",
          message: "Lease updates belong in the XState lease machine.",
        },
      ],
    },
  },
  {
    files: ["extensions/**/*.test.mjs"],
    rules: {
      "sonarjs/no-duplicate-string": "off",
    },
  },
);
