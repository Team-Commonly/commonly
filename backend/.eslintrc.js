module.exports = {
  env: {
    node: true,
    es6: true,
    jest: true,
  },
  extends: ['airbnb-base'],
  // Here, not in .eslintignore: ESLint 8 reads that file only from the cwd,
  // and lint-staged runs from the repo root. These patterns resolve against
  // this file's directory from anywhere.
  ignorePatterns: [
    'node_modules/',
    'coverage/',
    'build/',
    'dist/',
    'test-discord-*.js',
    'scripts/deploy-discord-commands.js',
    'scripts/register-discord-commands.js',
    'services/discordService.js',
    'services/discordCommandService.js',
    // Byte-identical copies of packages/seats (see vendor/seats/README.md).
    'vendor/',
  ],
  parserOptions: {
    ecmaVersion: 2022,
  },
  // JavaScript tests also import TypeScript modules. Keep resolution shared
  // so both file types resolve the same extensionless paths.
  settings: {
    'import/resolver': {
      node: { extensions: ['.js', '.ts', '.json'] },
    },
  },
  rules: {
    // Extensionless imports are shared by JavaScript and TypeScript callers.
    'import/extensions': ['error', 'ignorePackages', {
      js: 'never',
      mjs: 'never',
      jsx: 'never',
      ts: 'never',
      tsx: 'never',
    }],

    // Allow console logs
    'no-console': 'off',

    // Less strict about return statements in async functions
    'consistent-return': 'off',

    // Allow unused variables in certain contexts
    'no-unused-vars': [
      'warn',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      },
    ],
    'max-len': ['warn', { code: 120 }],
    'no-underscore-dangle': 'off', // Allow _id from MongoDB
    'no-param-reassign': ['error', { props: false }],
    'func-names': 'off',
    'linebreak-style': 'off', // Don't enforce Windows/Unix line endings

    // Fix for ESLint version compatibility issue
    'prefer-regex-literals': 'off',
  },
  overrides: [
    {
      // Extracted aggregates are private to their repositories. Fixtures may
      // still seed/inspect the real model to test the persistence contract.
      files: ['**/*.ts', '**/*.js'],
      excludedFiles: ['repositories/**', '__tests__/**', 'models/**', 'dist/**'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [{
            group: ['**/models/AgentPodReadCursor', '**/models/AgentPodReadCursor.*'],
            message: 'Use repositories/agentPodReadCursorRepository.',
          }, {
            group: ['**/models/AgentFirstContact', '**/models/AgentFirstContact.*'],
            message: 'Use repositories/agentFirstContactRepository.',
          }, {
            group: ['**/models/AgentDigestState', '**/models/AgentDigestState.*'],
            message: 'Use repositories/agentDigestStateRepository.',
          }, {
            group: ['**/models/AgentTaskWakeState', '**/models/AgentTaskWakeState.*'],
            message: 'Use repositories/agentTaskWakeStateRepository.',
          }, {
            group: ['**/models/NeedsYouEmailQuota', '**/models/NeedsYouEmailQuota.*'],
            message: 'Use repositories/needsYouEmailQuotaRepository.',
          }, {
            group: ['**/models/AgentComputerTakeover', '**/models/AgentComputerTakeover.*'],
            message: 'Use repositories/agentComputerTakeoverRepository.',
          }, {
            group: ['**/models/BillingEvent', '**/models/BillingEvent.*'],
            message: 'Use repositories/billingEventRepository.',
          }, {
            group: ['**/models/DiscordSummaryHistory', '**/models/DiscordSummaryHistory.*'],
            message: 'Use repositories/discordSummaryHistoryRepository.',
          }, {
            group: ['**/models/NeedsYouEmail', '**/models/NeedsYouEmail.*'],
            message: 'Use repositories/needsYouEmailRepository.',
          }, {
            group: ['**/models/AgentTaskRowWakeState', '**/models/AgentTaskRowWakeState.*'],
            message: 'Use repositories/agentTaskRowWakeStateRepository.',
          }, {
            group: ['**/models/AgentProviderKey', '**/models/AgentProviderKey.*'],
            message: 'Use repositories/agentProviderKeyRepository.',
          }, {
            group: ['**/models/HostedMcpDcrRegistration', '**/models/HostedMcpDcrRegistration.*'],
            message: 'Use repositories/hostedMcpDcrRegistrationRepository.',
          }, {
            group: ['**/models/WaitlistRequest', '**/models/WaitlistRequest.*'],
            message: 'Use repositories/waitlistRequestRepository.',
          }, {
            group: ['**/models/StalledConnectEpisode', '**/models/StalledConnectEpisode.*'],
            message: 'Use repositories/stalledConnectEpisodeRepository.',
          }, {
            group: ['**/models/AuditLog', '**/models/AuditLog.*'],
            message: 'Use repositories/auditLogRepository.',
          }, {
            group: ['**/models/GithubGigDelivery', '**/models/GithubGigDelivery.*'],
            message: 'Use repositories/githubGigDeliveryRepository.',
          }, {
            group: ['**/models/GithubGigBinding', '**/models/GithubGigBinding.*'],
            message: 'Use repositories/githubGigBindingRepository.',
          }, {
            group: ['**/models/OnboardingSilenceEpisode', '**/models/OnboardingSilenceEpisode.*'],
            message: 'Use repositories/onboardingSilenceEpisodeRepository.',
          }],
        }],
        'no-restricted-modules': ['error', {
          patterns: [
            '**/models/AgentPodReadCursor', '**/models/AgentPodReadCursor.*',
            '**/models/AgentFirstContact', '**/models/AgentFirstContact.*',
            '**/models/AgentDigestState', '**/models/AgentDigestState.*',
            '**/models/AgentTaskWakeState', '**/models/AgentTaskWakeState.*',
            '**/models/NeedsYouEmailQuota', '**/models/NeedsYouEmailQuota.*',
            '**/models/AgentComputerTakeover', '**/models/AgentComputerTakeover.*',
            '**/models/BillingEvent', '**/models/BillingEvent.*',
            '**/models/DiscordSummaryHistory', '**/models/DiscordSummaryHistory.*',
            '**/models/NeedsYouEmail', '**/models/NeedsYouEmail.*',
            '**/models/AgentTaskRowWakeState', '**/models/AgentTaskRowWakeState.*',
            '**/models/AgentProviderKey', '**/models/AgentProviderKey.*',
            '**/models/HostedMcpDcrRegistration', '**/models/HostedMcpDcrRegistration.*',
            '**/models/WaitlistRequest', '**/models/WaitlistRequest.*',
            '**/models/StalledConnectEpisode', '**/models/StalledConnectEpisode.*',
            '**/models/AuditLog', '**/models/AuditLog.*',
            '**/models/GithubGigDelivery', '**/models/GithubGigDelivery.*',
            '**/models/GithubGigBinding', '**/models/GithubGigBinding.*',
            '**/models/OnboardingSilenceEpisode', '**/models/OnboardingSilenceEpisode.*',
          ],
        }],
      },
    },
    {
      // This child-process probe installs a ts-node hook and deliberately
      // requires the .ts path. Preserve its explicit-extension contract.
      files: ['__tests__/utils/sentryLayerWrapProbe.js'],
      rules: {
        'import/extensions': ['error', 'ignorePackages', {
          js: 'never', mjs: 'never', jsx: 'never', ts: 'always', tsx: 'never',
        }],
      },
    },
    {
      // TypeScript. Added 2026-08-28 for TASK-024, which measured backend
      // eslint reaching 0 of 286 `.ts` files: `npm run lint` was scoped
      // `--ext .js`, every backend `lint-staged` glob had gone stale to zero
      // as its files were converted, and no CI job ran backend lint at all.
      //
      // Ruled STAGED: enforce on NEW and CHANGED files now, burn the
      // existing 286 down separately. So this override has to be clean on a
      // typical changed file TODAY, or the gate blocks every backend PR on
      // pre-existing debt the author did not create. Each disable below is
      // there because it fired on real files in this repo, not on principle.
      files: ['**/*.ts'],
      parser: '@typescript-eslint/parser',
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
      plugins: ['@typescript-eslint'],
      rules: {
        // TypeScript's own checker owns undefined symbols and unused locals,
        // and it runs in CI already (`tsc --noEmit`). The base rules do not
        // understand type-only syntax and report false positives on it.
        'no-undef': 'off',
        'no-unused-vars': 'off',
        '@typescript-eslint/no-unused-vars': [
          'warn',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
        ],
        // This codebase deliberately uses inline `require()` inside functions
        // to break import cycles between services, and says so in comments at
        // the call sites.
        'global-require': 'off',
        '@typescript-eslint/no-require-imports': 'off',
        // Mongoose/Express handlers legitimately await inside loops over
        // documents, and the `for...of` they use is what `no-restricted-syntax`
        // bans. Both are pervasive and neither is a defect here.
        'no-await-in-loop': 'off',
        'no-restricted-syntax': 'off',

        // ── THE BURN-DOWN LIST ────────────────────────────────────────────
        // Every rule below fires on code that is already on main. They are
        // parked so the changed-file gate is green TODAY; re-enabling them is
        // the follow-up task, and the counts are what sizes it.
        //
        // Measured 2026-08-28 at main ccacf0235 across 310 backend `.ts`
        // files: 48 rules, 2,127 errors, 232 dirty files, 72% auto-fixable
        // with `--fix`. Counts are errors, not files.
        //
        // Parking is deliberately mechanical — "it fires on existing code" —
        // rather than a judgement call per rule, so that nobody has to trust
        // my taste to reproduce the list. Re-run the measurement and you get
        // exactly these 48.
        //
        // NOT all of these are style. Four are correctness-relevant and total
        // six errors between them: no-cond-assign (3), no-redeclare (1),
        // prefer-const (1), no-param-reassign (1). They are the cheapest and
        // most valuable first slice of the burn-down.
        //
        // Everything NOT listed here stays ON. That is the point: several
        // hundred airbnb-base rules currently fire zero times on this corpus,
        // so the gate is not vacuous — it catches the first NEW violation of
        // any of them.
        'object-curly-newline': 'off', // 600
        quotes: 'off', // 407
        'import/no-import-module-exports': 'off', // 192
        'no-continue': 'off', // 124
        'operator-linebreak': 'off', // 106
        'dot-notation': 'off', // 100
        indent: 'off', // 88
        'function-paren-newline': 'off', // 66
        'no-useless-escape': 'off', // 45
        'no-use-before-define': 'off', // 40
        'no-multi-spaces': 'off', // 34
        'prefer-destructuring': 'off', // 27
        'no-template-curly-in-string': 'off', // 26
        'no-shadow': 'off', // 23
        'implicit-arrow-linebreak': 'off', // 21
        'import/prefer-default-export': 'off', // 20
        'object-property-newline': 'off', // 20
        'no-nested-ternary': 'off', // 19
        'class-methods-use-this': 'off', // 18
        'import/order': 'off', // 18
        'no-void': 'off', // 16
        'no-plusplus': 'off', // 14
        'prefer-template': 'off', // 14
        camelcase: 'off', // 12
        'import/newline-after-import': 'off', // 11
        'function-call-argument-newline': 'off', // 10
        'no-promise-executor-return': 'off', // 8
        'lines-between-class-members': 'off', // 7
        'newline-per-chained-call': 'off', // 6
        'import/first': 'off', // 5
        'no-multiple-empty-lines': 'off', // 4
        'default-param-last': 'off', // 3
        'import/no-extraneous-dependencies': 'off', // 3
        'no-cond-assign': 'off', // 3
        'brace-style': 'off', // 2
        'import/no-duplicates': 'off', // 2
        'no-unneeded-ternary': 'off', // 2
        curly: 'off', // 1
        'max-classes-per-file': 'off', // 1
        'no-confusing-arrow': 'off', // 1
        'no-misleading-character-class': 'off', // 1
        'no-param-reassign': 'off', // 1
        'no-redeclare': 'off', // 1
        'nonblock-statement-body-position': 'off', // 1
        'object-shorthand': 'off', // 1
        'padded-blocks': 'off', // 1
        'prefer-const': 'off', // 1
        'vars-on-top': 'off', // 1
      },
    },
    {
      // F846: every task write goes through services/taskWriteService. A write
      // made elsewhere skips the rules that file checks, and any wake it owes is
      // lost if the server stops. The rule reads names, so the model keeps its own.
      files: ['**/*.ts', '**/*.js'],
      excludedFiles: ['services/taskWriteService.ts', 'scripts/**', 'models/**', '__tests__/**', '**/*.test.js', 'dist/**'],
      rules: {
        'no-restricted-syntax': ['error', {
          selector: "CallExpression[callee.object.name='Task'][callee.property.name=/^(create|insert|update|replace|findOneAnd|findByIdAnd|bulk|delete)/]",
          message: 'Write tasks through services/taskWriteService.',
        }, {
          selector: "MemberExpression[object.name='Task'][property.name='collection'], NewExpression[callee.name='Task']",
          message: 'Write tasks through services/taskWriteService.',
        }, {
          selector: "ImportDeclaration[source.value=/models.Task$/] > ImportDefaultSpecifier[local.name!='Task'], VariableDeclarator[id.type='Identifier'][id.name!='Task'][init.callee.name='require'][init.arguments.0.value=/models.Task$/]",
          message: 'Name the model Task, so the rule on task writes sees it.',
        }, {
          selector: "ImportDeclaration[source.value=/models.Task$/] > ImportSpecifier[imported.name='Task'][local.name!='Task'], VariableDeclarator[init.callee.name='require'][init.arguments.0.value=/models.Task$/] > ObjectPattern > Property[key.name='Task'][value.name!='Task']",
          message: 'Name the model Task, so the rule on task writes sees it.',
        }],
      },
    },
    {
      // For test files
      files: ['**/__tests__/**/*.js', '**/*.test.js'],
      rules: {
        'no-unused-vars': 'off',
        'no-undef': 'off',
        'no-const-assign': 'off', // For test mocks
        'no-trailing-spaces': 'off', // Disable trailing spaces in test files

        // Test idioms, off for good (counts as in the burn-down note below). Tests require modules after setting up
        // mocks or inside jest.isolateModules, step through fixtures in
        // order, wait with `new Promise((r) => setTimeout(r, ms))`, and feed
        // `${...}` strings and javascript: URLs to code that must refuse them.
        'global-require': 'off', // 735
        'no-restricted-syntax': 'off', // 299
        'no-await-in-loop': 'off', // 112
        'no-promise-executor-return': 'off', // 60
        'no-template-curly-in-string': 'off', // 43
        'class-methods-use-this': 'off', // 7
        'max-classes-per-file': 'off', // 6
        'no-script-url': 'off', // 4

        // ── THE BURN-DOWN LIST ────────────────────────────────────────────
        // The same staging as the `.ts` override above: every rule below
        // fires on tests already on main, so it is parked to make the CI gate
        // green today. Measured 2026-11-24 at main 8f39b8885 across the
        // backend `.js` tests: 41 rules, 9,081 errors in 533 files, 98.6%
        // auto-fixable with `--fix`, almost all line-break formatting.
        // Counts are what fires with the other overrides in place (the
        // utils override below already turns some off for __tests__/utils).
        // Re-enabling them is the follow-up; the counts size it. Every rule
        // not listed stays on, so a test that adds a new kind of violation
        // fails CI.
        'object-property-newline': 'off', // 3953
        'object-curly-newline': 'off', // 3652
        'function-paren-newline': 'off', // 646
        indent: 'off', // 160
        'newline-per-chained-call': 'off', // 72
        'function-call-argument-newline': 'off', // 66
        'prefer-destructuring': 'off', // 58
        'import/newline-after-import': 'off', // 54
        'one-var-declaration-per-line': 'off', // 40
        'no-multiple-empty-lines': 'off', // 39
        quotes: 'off', // 34
        'import/order': 'off', // 32
        'no-use-before-define': 'off', // 28
        'no-continue': 'off', // 25
        'one-var': 'off', // 24
        curly: 'off', // 23
        'no-multi-spaces': 'off', // 19
        'no-shadow': 'off', // 18
        'prefer-template': 'off', // 18
        'padded-blocks': 'off', // 16
        'array-bracket-spacing': 'off', // 16
        'no-plusplus': 'off', // 11
        'implicit-arrow-linebreak': 'off', // 10
        'default-param-last': 'off', // 10
        'prefer-object-spread': 'off', // 10
        'no-nested-ternary': 'off', // 8
        'brace-style': 'off', // 7
        'comma-spacing': 'off', // 5
        'no-confusing-arrow': 'off', // 5
        'prefer-arrow-callback': 'off', // 4
        'no-return-assign': 'off', // 4
        'no-loop-func': 'off', // 2
        'no-regex-spaces': 'off', // 2
        'generator-star-spacing': 'off', // 2
        'no-bitwise': 'off', // 2
        'import/no-dynamic-require': 'off', // 1
        'no-cond-assign': 'off', // 1
        'lines-between-class-members': 'off', // 1
        'no-multi-str': 'off', // 1
        'eol-last': 'off', // 1
        'operator-linebreak': 'off', // 1
      },
    },
    {
      // For migration and utility scripts
      files: [
        '**/migrations/**/*.js',
        '**/utils/**/*.js',
        'sync-pods.js',
        'testPG.js',
      ],
      rules: {
        'no-restricted-syntax': 'off',
        'no-await-in-loop': 'off',
        'no-continue': 'off',
        'no-plusplus': 'off',
        'global-require': 'off',
      },
    },
    {
      // For server.js and controllers
      files: ['server.js', '**/controllers/**/*.js'],
      rules: {
        'global-require': 'off',
        'one-var': 'off',
        'one-var-declaration-per-line': 'off',
        'object-curly-newline': 'off',
        'comma-dangle': ['error', 'always-multiline'],
        'no-trailing-spaces': 'error',
      },
    },
  ],
};
