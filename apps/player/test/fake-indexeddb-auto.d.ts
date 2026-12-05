// fake-indexeddb ships the types for its "./auto" subpath (auto.d.ts says
// `declare module "fake-indexeddb/auto";`) but its package.json "exports"
// map gives "./auto" no "types" condition, so TypeScript (moduleResolution
// "Bundler") cannot resolve it and reports TS7016. This declaration is the
// package's own one, repeated here so the import in saveStore.test.ts
// typechecks. The import is side-effect-only (it installs a global
// indexedDB), so an empty module declaration is enough.
declare module 'fake-indexeddb/auto';
