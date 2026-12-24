// Ambient-only declarations: globals that need to live in a file with
// no top-level `export` so TypeScript treats them as truly ambient
// (a file with any export becomes a module).

/** Vite `define` replaces this with the build's CalVer timestamp. */
declare const __APP_VERSION__: string;

/**
 * Vite handles CSS imports (`import './styles.css'`) at build time;
 * TS 6.0 started erroring on unresolvable side-effect imports (TS2882),
 * so declare the pattern as an ambient module.
 */
declare module '*.css';

// A file's own text (vite's `?raw`): the iPhone widget's script, which the setup page copies.
declare module '*?raw' {
  const text: string;
  export default text;
}
