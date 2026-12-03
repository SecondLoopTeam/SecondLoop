/**
 * React Flow ships its stylesheet as a CSS file, not a module.
 *
 * The specifier is declared exactly rather than as a `*.css` wildcard on purpose: this
 * package type-checks with no `vite/client` types, while the app that consumes it gets a
 * `*.css` wildcard from there. A second wildcard here would merge into the same ambient
 * module and collide on its default export, so this one stays narrowly scoped.
 */
declare module '@xyflow/react/dist/style.css' {
  const css: string;
  export default css;
}
