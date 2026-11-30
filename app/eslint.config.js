// Catches mistakes that vue-tsc does not: unused refs, mutated props, wrong
// v-for keys and the like. Formatting is left alone.
import pluginVue from 'eslint-plugin-vue'
import { defineConfigWithVueTs, vueTsConfigs } from '@vue/eslint-config-typescript'

export default defineConfigWithVueTs(
  {
    ignores: ['dist', 'release', 'node_modules', 'src/wasm', 'test-results', 'playwright-report', 'firmware', 'build', 'linux'],
  },
  pluginVue.configs['flat/essential'],
  vueTsConfigs.recommended,
  {
    rules: {
      // Views are named for what they are: Home, Editor, Wizard.
      'vue/multi-word-component-names': 'off',
      // A session is one shared reactive object that every view changes in
      // place; replacing a prop is still caught.
      'vue/no-mutating-props': ['error', { shallowOnly: true }],
      // `{ link: _, ...rest }` drops a field on purpose.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }],
    },
  },
  {
    // Electron's main process is CommonJS.
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
)
