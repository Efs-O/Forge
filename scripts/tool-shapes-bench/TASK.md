Work only inside the folder `.bench/tool-shapes/`.

1. Make a plan of three steps with the update_plan tool before you start.
2. Read `src/greet.js`, `src/math.js` and `src/config.js` in that folder.
3. Use the shell to run `rg -n TODO .bench/tool-shapes`.
4. Ask the user with the ask_user tool which label `config.js` should use, offering `bench` and `demo`.
5. Make these four edits:
   - `greet` returns `'Hello, ' + name + '!'`.
   - In `math.js`, replace the TODO line with `export function mul(a, b) { return a * b; }`.
   - `config.retries` becomes `3`.
   - `config.label` becomes the label the user chose.
6. Use the shell to run `node .bench/tool-shapes/test/run.mjs` and report its output.

Do not touch any other file.
