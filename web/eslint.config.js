// v47h (3.75 point 3): run before each release - React hooks must not sit after an early return (that blanked the invoice screen in v47g)
import tseslint from 'typescript-eslint';
import hooks from 'eslint-plugin-react-hooks';
export default [
  { files: ['src/**/*.{ts,tsx}'], languageOptions: { parser: tseslint.parser }, plugins: { 'react-hooks': hooks },
    rules: { 'react-hooks/rules-of-hooks': 'error' } },
];
