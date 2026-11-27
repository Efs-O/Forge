Work only inside the folder `.bench/tool-shapes/`.

1. Make a plan of three steps with the update_plan tool before you start.
2. Read `src/greet.js`, `src/math.js` and `src/config.js` in that folder.
3. Use the shell to run `rg -n TODO .bench/tool-shapes`.
4. Make these four edits:
   - `greet` returns `'Hello, ' + name + '!'`.
   - In `math.js`, replace the TODO line with `export function mul(a, b) { return a * b; }`.
   - `config.retries` becomes `3`.
   - `config.label` becomes `'bench'`.
5. Use the shell to run `node .bench/tool-shapes/test/run.mjs` and report its output.

Do not touch any other file.
